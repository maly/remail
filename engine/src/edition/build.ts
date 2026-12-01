import { readFileSync } from 'node:fs';
import { sha256 } from '../artifacts.ts';
import type { FrozenOrModel } from '../config.ts';
import { isUniqueViolation } from '../db.ts';
import { EngineError } from '../errors.ts';
import { ownsDb } from '../instance.ts';
import { expectedProvider } from '../models/policy.ts';
import { orConfigSha } from '../models/runner.ts';
import type { Preprocessor } from '../work/preprocess.ts';
import { bootstrapResolved } from '../work/shared.ts';
import type {
  AccountSyncResult, BuildPhase, BuildService, BuildStatus, CallStatus, Clock, Db, EditionOutputV2, EditorInput, EventBus,
  FailReason, ModelRunner, Ms, OrRequestBody, SyncService, TextPipeline, TriggerResult,
} from '../types.ts';
import { HANDLED_MESSAGE_SQL } from './done.ts';
import { ASSEMBLERS, ASSEMBLER_VERSION } from './assemble.ts';
import { assembleMeta, buildAccounts, freeze, getBuild, IntegrityError, labelOf, type BuildRow } from './freeze.ts';
import { publishTx, readVerified, type PublishHooks, type ReadableArtifacts } from './publish.ts';
import { viewItemIds } from './items.ts';
import { createValidator } from './validate.ts';
import type { LinkFetcher, LinkFetchResult } from './links.ts';
import { pinActive, pinnedPolicy } from '../policy/store.ts';

// Build orchestration (architecture §8.3–§8.5, spec §5):
//   trigger → lock (partial unique index, one 'building' row) → sync (bounded) → immutable snapshot incl. per-account
//   sync state (one tx) → preprocess (wait ≤ PREPROCESS_WAIT_S for Jev and segmentation of the snapshot, korekce po vydání
//   č. 1) → freeze (exact editor input, artifacts) → ONE editor call (600 s end-to-end) → strict
//   validation → deterministic assembly → atomic publication consuming the whole snapshot.
// Any failure leaves the delta untouched. An empty delta ends as 'empty' without any model call.

export interface BuildHooks extends PublishHooks {
  afterPhase?(buildId: number, phase: BuildPhase): void | Promise<void>;
}

export interface BuildDeps {
  db: Db;
  clock: Clock;
  bootId: string;
  artifacts: ReadableArtifacts;
  events: EventBus;
  sync: Pick<SyncService, 'syncAll' | 'retryContent'>;
  runner: ModelRunner;
  pipeline: TextPipeline;
  editorSchema: Record<string, unknown>;     // frozen/editor.schema.v3.json
  editorModel: FrozenOrModel;                // config.models.editor
  // Without a preprocessor (unit tests of the build alone) the build freezes right after the snapshot.
  preprocess?: Preprocessor;
  // Links of the HTML parts (korekce odkazů): originals read from Gmail concurrently with the preprocessing, at most
  // LINK_FETCH_TIMEOUT_S. Without it the editor gets only the links of the text.
  links?: { fetcher: LinkFetcher; key: Buffer };
  config: { buildTimeoutS: number; buildSyncTimeoutS: number; editorInputTokenLimit: number; preprocessWaitS?: number;
    linkFetchTimeoutS?: number };
  hooks?: BuildHooks;
  onError?(e: unknown): void;                // technical errors only
}

export interface EngineBuildService extends BuildService {
  activeBuildId(): number | null;
}

class Stopped extends Error {
  constructor() {
    super('build is no longer active');
    this.name = 'Stopped';
  }
}

export function editorBody(input: Pick<EditorInput, 'system' | 'user'>, m: FrozenOrModel, schema: unknown): OrRequestBody {
  return {
    model: m.model,
    max_tokens: m.maxTokens,
    stream: true,
    reasoning: { effort: m.reasoningEffort },
    provider: expectedProvider(m),
    response_format: { type: 'json_schema', json_schema: { name: 'edition', strict: true, schema } },
    usage: { include: true },
    messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
  };
}

// Pause between sync attempts of a build when no account synced (all failed), within BUILD_SYNC_TIMEOUT_S.
export const SYNC_RETRY_MS = 10_000;

export function failReasonOf(s: CallStatus): FailReason {
  switch (s) {
    case 'budget_denied': return 'budget_exhausted';
    case 'policy_denied': return 'policy_denied';
    case 'truncated': return 'truncated';
    case 'invalid_json': return 'invalid_output';
    case 'timeout': case 'aborted': case 'late': return 'timeout';
    default: return 'editor_error';
  }
}

export function createBuildService(d: BuildDeps): EngineBuildService {
  const { db, clock, events } = d;
  const validate = createValidator(d.editorSchema);
  const running = new Set<Promise<void>>();

  const emitBuild = (id: number) => {
    const b = db.get<{ status: BuildStatus; phase: BuildPhase; fail_reason: FailReason | null }>(
      'SELECT status, phase, fail_reason FROM builds WHERE id = ?', id);
    if (!b) return;
    events.emit({ type: 'build', data: { id, status: b.status, phase: b.phase, ...(b.fail_reason ? { failReason: b.fail_reason } : {}) } });
  };

  function fail(id: number, reason: FailReason, detail: string, timings?: Record<string, unknown>): boolean {
    const r = db.run(
      `UPDATE builds SET status = 'failed', fail_reason = ?, fail_detail = ?, finished_at = ?, timings_json = coalesce(?, timings_json)
        WHERE id = ? AND status = 'building'`,
      reason, detail.slice(0, 500), clock.now(), timings ? JSON.stringify(timings) : null, id,
    );
    if (r.changes === 1) emitBuild(id);
    return r.changes === 1;
  }

  function recordSlotRow(slotUtc: number | undefined, outcome: string, buildId: number | null): void {
    if (slotUtc === undefined) return;
    db.run('INSERT INTO schedule_slots (slot_utc, label, outcome, build_id, decided_at) VALUES (?, ?, ?, ?, ?)',
      slotUtc, labelOf('scheduled', slotUtc), outcome, buildId, clock.now());
  }

  const activeBuildId = () => db.get<{ id: number }>("SELECT id FROM builds WHERE status = 'building'")?.id ?? null;

  function trigger(kind: 'scheduled' | 'adhoc', slotUtc?: Ms, o: { retry?: boolean } = {}): TriggerResult {
    if (kind !== 'scheduled' && kind !== 'adhoc') throw new EngineError('bad_request', 'invalid trigger');
    if (kind === 'scheduled' && (slotUtc === undefined || !Number.isFinite(slotUtc))) throw new EngineError('bad_request', 'scheduled build needs a slot');
    const slot = kind === 'scheduled' ? slotUtc : undefined;
    // A retry keeps the slot (label) of the failed build; the slot itself was recorded by the first attempt.
    const recordSlot = (s: number | undefined, outcome: string, buildId: number | null) => {
      if (!o.retry) recordSlotRow(s, outcome, buildId);
    };
    const res = db.tx((): TriggerResult => {
      // Checked in the transaction: a paused process that lost the database to a takeover starts nothing.
      if (!ownsDb(db, d.bootId)) throw new EngineError('conflict', 'this engine instance no longer owns the database');
      if (!bootstrapResolved(db)) {
        recordSlot(slot, 'skipped_bootstrap', null);
        return { started: false, code: 'bootstrap_unresolved' };
      }
      const now = clock.now();
      let id: number;
      try {
        id = db.run(
          `INSERT INTO builds (trigger, slot_utc, status, phase, boot_id, started_at, deadline_at)
           VALUES (?, ?, 'building', 'sync', ?, ?, ?)`,
          kind, slot ?? null, d.bootId, now, now + d.config.buildTimeoutS * 1000,
        ).lastInsertRowid;
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        const busy = activeBuildId() ?? 0;
        recordSlot(slot, 'skipped_busy', busy || null);
        return { started: false, code: 'busy', buildId: busy };
      }
      // V0.2 "Kalibrace redakce": the build keeps the prompt and profile versions active right now; a version approved
      // while it runs applies only to the next build.
      pinActive(db, id);
      recordSlot(slot, 'started', id);
      return { started: true, buildId: id };
    });
    if (res.started) {
      emitBuild(res.buildId);
      const p: Promise<void> = run(res.buildId).catch((e) => d.onError?.(e)).finally(() => running.delete(p));
      running.add(p);
    }
    return res;
  }

  async function run(id: number): Promise<void> {
    const b0 = getBuild(db, id)!;
    const t0 = clock.now();
    const timings: Record<string, unknown> = {};
    let mark = t0;
    const lap = (phase: string) => {
      const now = clock.now();
      timings[phase] = now - mark;
      mark = now;
    };
    const snapshotTimings = () => ({ ...timings, total: clock.now() - t0 });
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = clock.setTimeout(() => {
      // Synchronous: abort the editor, then fail. A publication transaction cannot be interleaved (DatabaseSync).
      timedOut = true;
      ctrl.abort(new DOMException('build deadline', 'TimeoutError'));
      fail(id, 'timeout', 'build deadline reached', snapshotTimings());
    }, Math.max(0, b0.deadline_at - clock.now()));

    // The timer only interrupts waiting; it is not the only proof of expiry. Synchronous work (input preparation,
    // artifact fsync) can block the event loop past the deadline before the timer is delivered, so the clock is checked
    // at every phase transition and right before the paid call. Lost ownership (takeover) stops the build as well.
    const guard = () => {
      if (!ownsDb(db, d.bootId)) {
        ctrl.abort(new DOMException('instance lost', 'AbortError'));
        throw new Stopped();
      }
      if (clock.now() >= b0.deadline_at) {
        timedOut = true;
        ctrl.abort(new DOMException('build deadline', 'TimeoutError'));
        fail(id, 'timeout', 'build deadline reached', snapshotTimings());
        throw new Stopped();
      }
    };
    const setPhase = async (phase: BuildPhase) => {
      guard();
      const r = db.run("UPDATE builds SET phase = ? WHERE id = ? AND status = 'building'", phase, id);
      if (r.changes !== 1) throw new Stopped();
      emitBuild(id);
      await d.hooks?.afterPhase?.(id, phase);
    };
    const isCurrent = () => {
      const b = db.get<{ status: string; boot_id: string; deadline_at: number }>('SELECT status, boot_id, deadline_at FROM builds WHERE id = ?', id);
      return !!b && b.status === 'building' && b.boot_id === d.bootId && clock.now() < b.deadline_at && ownsDb(db, d.bootId);
    };

    try {
      // ── sync ──
      await d.hooks?.afterPhase?.(id, 'sync');
      const syncDeadline = Math.min(b0.deadline_at, clock.now() + d.config.buildSyncTimeoutS * 1000);
      let results = await d.sync.syncAll({ deadlineAt: syncDeadline });
      // No account synced (typically the network right after the computer wakes up and the scheduler catches up a slot):
      // try again within the sync budget instead of freezing an empty delta (incident 27. 11. 2026, ENOTFOUND).
      while (results.length > 0 && results.every((r) => !r.ok) && clock.now() + SYNC_RETRY_MS < syncDeadline) {
        await new Promise<void>((res) => { clock.setTimeout(res, SYNC_RETRY_MS); });
        guard();
        results = await d.sync.syncAll({ deadlineAt: syncDeadline });
      }
      await bounded(d.sync.retryContent(), syncDeadline);
      lap('sync');

      // ── snapshot (one transaction) ──
      await setPhase('snapshot');
      const count = snapshot(id, results);
      lap('snapshot');
      if (count === 0) {
        db.run('UPDATE builds SET timings_json = ? WHERE id = ?', JSON.stringify(snapshotTimings()), id);
        emitBuild(id);
        return;
      }

      // ── links of the HTML parts: started now, runs during the preprocessing; never blocks the edition ──
      const linksP: Promise<LinkFetchResult> | null = d.links
        ? d.links.fetcher.fetch(snapshotLinkRows(id), {
          deadlineAt: Math.min(b0.deadline_at, clock.now() + (d.config.linkFetchTimeoutS ?? 60) * 1000), signal: ctrl.signal,
        })
        : null;

      // ── preprocess: Jev and segmentation of the snapshot, bounded; afterwards the existing fallback applies ──
      if (d.preprocess) {
        await setPhase('preprocess');
        const report = await d.preprocess.settle(id, {
          maxWaitMs: (d.config.preprocessWaitS ?? 0) * 1000, deadlineAt: b0.deadline_at, signal: ctrl.signal,
        });
        timings.preprocessing = report;
        d.artifacts.writeJson(`builds/${id}/preprocess.json`, report);
        lap('preprocess');
      }

      let links: LinkFetchResult | null = null;
      if (linksP) {
        links = await linksP;
        timings.links = links.report;
        d.artifacts.writeJson(`builds/${id}/links.json`, links.report);    // counts only: no target, no text
        lap('linksWait');
      }

      // ── freeze ──
      await setPhase('freeze');
      const b1 = getBuild(db, id)!;
      const accs = buildAccounts(db, id);
      const policy = pinnedPolicy(db, b1);                             // IntegrityError on a SHA-256 mismatch
      const fr = freeze({ db, artifacts: d.artifacts, pipeline: d.pipeline }, b1, {
        label: labelOf(b1.trigger, b1.slot_utc), at: b1.started_at,
        accounts: accs.map((a) => a.account), unsynced: accs.filter((a) => !a.synced).map((a) => a.account),
        ...(links && d.links ? { links: { bySeq: links.bySeq, key: d.links.key } } : {}),
        ...(policy ? { policy } : {}),
      });
      links = null;                                                     // the temporary map is not kept
      timings.metrics = fr.metrics;
      timings.artifacts = fr.refs;
      const body = editorBody(fr.input, d.editorModel, d.editorSchema);
      db.run('UPDATE builds SET artifact_dir = ?, input_sha256 = ?, config_sha256 = ? WHERE id = ?',
        `builds/${id}`, fr.refs.input.sha256, orConfigSha(body), id);
      lap('freeze');
      if (fr.input.estTokens > d.config.editorInputTokenLimit) {
        // Never truncated silently and never split into several editor calls (spec §9): reported as unprocessed.
        fail(id, 'input_too_large',
          `estimated ${fr.input.estTokens} input tokens > limit ${d.config.editorInputTokenLimit}; ${fr.metrics.messages} messages stay unprocessed`,
          snapshotTimings());
        return;
      }

      // ── editor (one call) ──
      await setPhase('editor');
      guard();
      const editorStart = clock.now();
      const out = await d.runner.runOpenRouter('editor', body, {
        buildId: id, signal: ctrl.signal, artifactDir: `builds/${id}`, isCurrent,
      });
      db.run('UPDATE builds SET editor_call_id = ? WHERE id = ?', out.callId, id);
      if (out.result?.firstTokenAt) timings.editorFirstToken = out.result.firstTokenAt - editorStart;
      lap('editor');
      if (out.status !== 'ok') {
        // Only technical facts: call id, status, HTTP status. model_calls.error may carry provider text (which can quote
        // mail) and is never copied here; the call row and its artifacts stay the diagnostic record.
        const http = db.get<{ http_status: number | null }>('SELECT http_status FROM model_calls WHERE id = ?', out.callId)?.http_status;
        const expired = timedOut || clock.now() >= b0.deadline_at;
        fail(id, expired ? 'timeout' : failReasonOf(out.status), `editor call ${out.callId}: ${out.status}${http ? ` (HTTP ${http})` : ''}`,
          snapshotTimings());
        return;
      }

      // ── validate ──
      await setPhase('validate');
      const outPath = db.get<{ output_path: string | null }>('SELECT output_path FROM model_calls WHERE id = ?', out.callId)?.output_path;
      if (!outPath) throw new IntegrityError('editor output artifact missing');
      const outBytes = readFileSync(d.artifacts.absPath(outPath));
      const outputSha = sha256(outBytes);
      const v = validate(JSON.parse(outBytes.toString('utf8')), fr.input.manifest, out.result?.stopReason ?? null);
      d.artifacts.writeJson(`builds/${id}/validation.json`, {
        ok: v.ok, errors: v.errors, diagnostics: v.diagnostics, outputPath: outPath, outputSha256: outputSha,
      });
      timings.outputBytes = outBytes.length;
      if (v.diagnostics) timings.diagnostics = { uncitedMessages: v.diagnostics.uncitedMessages.length, uncitedSnippets: v.diagnostics.uncitedSnippets.length };
      lap('validate');
      if (!v.ok) {
        fail(id, v.reason, `validation: ${v.errors.slice(0, 5).join('; ')}`, snapshotTimings());
        return;
      }

      // ── assemble ──
      await setPhase('assemble');
      const publishedAt = clock.now();
      const b2 = getBuild(db, id)!;
      const view = ASSEMBLERS[ASSEMBLER_VERSION](v.output as EditionOutputV2, fr.input.manifest, assembleMeta(db, b2, publishedAt));
      const viewRef = d.artifacts.writeJson(`builds/${id}/view.json`, view);
      lap('assemble');

      // ── publish ──
      await setPhase('publish');
      // Everything needed to display and reproduce the edition is on disk and verified before BEGIN.
      readVerified(d.artifacts, viewRef.path, viewRef.sha256);
      readVerified(d.artifacts, fr.refs.input.path, fr.refs.input.sha256);
      readVerified(d.artifacts, fr.refs.prepared.path, fr.refs.prepared.sha256);
      readVerified(d.artifacts, outPath, outputSha);
      const res = publishTx(db, {
        buildId: id, bootId: d.bootId, now: () => clock.now(), publishedAt, outputSha256: outputSha, viewSha256: viewRef.sha256,
        assemblerVersion: ASSEMBLER_VERSION, itemIds: viewItemIds(view), hooks: d.hooks,
        timingsJson: () => { lap('publish'); return JSON.stringify(snapshotTimings()); },
      });
      if (res.ok) {
        d.hooks?.afterCommit?.(id);
        emitBuild(id);
        events.emit({ type: 'edition_published', data: { id, publishedAt } });
        return;
      }
      // Too late or no longer ours: never publish; the result is diagnostic only.
      db.run("UPDATE model_calls SET status = 'late', error = 'publication refused' WHERE id = ? AND status = 'ok'", out.callId);
      if (res.why === 'integrity') fail(id, 'integrity_error', res.detail, snapshotTimings());
      else if (res.why === 'deadline') fail(id, 'timeout', 'deadline reached before publication', snapshotTimings());
    } catch (e) {
      if (e instanceof Stopped) return;
      if (e instanceof IntegrityError) fail(id, 'integrity_error', e.message, snapshotTimings());
      else {
        // Error messages can quote input (e.g. a JSON SyntaxError); only our own EngineError messages are kept.
        const msg = e instanceof EngineError ? `: ${e.message.slice(0, 200)}` : '';
        fail(id, 'internal', `${(e as Error)?.name ?? 'Error'}${msg}`, snapshotTimings());
        d.onError?.(e);
      }
    } finally {
      clock.clearTimeout(timer);
      try {
        const b = getBuild(db, id);
        if (b && b.status !== 'building') d.artifacts.writeJson(`builds/${id}/timings.json`, { status: b.status, failReason: b.fail_reason, ...snapshotTimings() });
      } catch {
        // diagnostic only (e.g. already written)
      }
    }
  }

  function snapshotLinkRows(id: number) {
    return db.all<{ seq: number; account: string; gmailId: string; contentStatus: string }>(
      `SELECT m.seq, m.account, m.gmail_id AS gmailId, c.status AS contentStatus
         FROM build_messages b JOIN messages m ON m.seq = b.message_seq JOIN message_content c ON c.seq = m.seq
        WHERE b.build_id = ? ORDER BY b.ref_n`, id);
  }

  // Closes the snapshot: per-account sync state + the whole delta (pending with content ok|failed) in one tx.
  function snapshot(id: number, results: AccountSyncResult[]): number {
    return db.tx(() => {
      const b = db.get<{ status: string }>('SELECT status FROM builds WHERE id = ?', id);
      if (b?.status !== 'building') throw new Stopped();
      for (const r of [...results].sort((x, y) => (x.account < y.account ? -1 : 1))) {
        const a = db.get<{ history_id: string | null; last_ok_at: number | null }>(
          'SELECT history_id, last_ok_at FROM accounts WHERE account = ?', r.account);
        db.run(
          `INSERT INTO build_accounts (build_id, account, synced, status, error, history_id, last_ok_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          id, r.account, r.ok ? 1 : 0, r.status, r.error, a?.history_id ?? null, a?.last_ok_at ?? null,
        );
      }
      // V0.2 "Příchozí pošta": messages the reader handled on their own stay out of the snapshot (build_skipped);
      // the publication marks them processed if they are still handled then.
      const rows = db.all<{ seq: number }>(
        `SELECT m.seq FROM messages m JOIN message_content c ON c.seq = m.seq
          WHERE m.state = 'pending' AND c.status IN ('ok', 'failed') AND NOT ${HANDLED_MESSAGE_SQL}
          ORDER BY m.internal_date, m.account, m.gmail_id`,
      );
      db.run(`INSERT INTO build_skipped (build_id, message_seq)
        SELECT ?, m.seq FROM messages m WHERE m.state = 'pending' AND ${HANDLED_MESSAGE_SQL}`, id);
      rows.forEach((r, i) => db.run('INSERT INTO build_messages (build_id, message_seq, ref_n) VALUES (?, ?, ?)', id, r.seq, i + 1));
      const unavailable = db.get<{ n: number }>(
        `SELECT count(*) AS n FROM messages m JOIN message_content c ON c.seq = m.seq WHERE m.state = 'pending' AND c.status = 'retrying'`,
      )?.n ?? 0;
      const incomplete = results.some((r) => !r.ok) || unavailable > 0 ? 1 : 0;
      if (rows.length === 0) {
        db.run(
          `UPDATE builds SET status = 'empty', phase = 'done', snapshot_count = 0, unavailable_count = ?, incomplete = ?, finished_at = ?
            WHERE id = ? AND status = 'building'`, unavailable, incomplete, clock.now(), id);
      } else {
        db.run('UPDATE builds SET snapshot_count = ?, unavailable_count = ?, incomplete = ? WHERE id = ?', rows.length, unavailable, incomplete, id);
      }
      return rows.length;
    });
  }

  function bounded(p: Promise<unknown>, until: Ms): Promise<void> {
    return new Promise((resolve) => {
      const h = clock.setTimeout(resolve, Math.max(0, until - clock.now()));
      p.then(() => {}, (e) => d.onError?.(e)).finally(() => {
        clock.clearTimeout(h);
        resolve();
      });
    });
  }

  return {
    trigger,
    activeBuildId,
    async whenIdle() {
      while (running.size) await Promise.allSettled([...running]);
    },
  };
}

export type { BuildRow };
