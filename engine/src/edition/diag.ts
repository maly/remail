import { readFileSync } from 'node:fs';
import { canonicalJson, sha256 } from '../artifacts.ts';
import { EngineError } from '../errors.ts';
import type { FrozenOrModel } from '../config.ts';
import { orConfigSha } from '../models/runner.ts';
import type { Clock, Db, Diag, EditionOutputV2, InputManifest, ModelRunner, OrRequestBody, TextPipeline } from '../types.ts';
import type { Preprocessor } from '../work/preprocess.ts';
import { ASSEMBLERS, ASSEMBLER_VERSION } from './assemble.ts';
import { editorBody } from './build.ts';
import { assembleMeta, buildAccounts, freeze, getBuild, labelOf } from './freeze.ts';
import { activePolicy } from '../policy/store.ts';
import { readVerified, type ReadableArtifacts } from './publish.ts';
import { createValidator } from './validate.ts';
import type { LinkFetcher, LinkFetchResult } from './links.ts';

// Diagnostics (architecture §10.6, spec §10): replay, rerun and read queries for /api/diag/*. Never user-facing.
//  - Replay: verifies the hashes of input.json and output.json, runs the assembler version of the build and compares
//    the view hash. Writes nothing.
//  - Rerun: the frozen request.json of the editor call, optionally with an explicit override of model, reasoning
//    effort or max_tokens (stored). Policy, budget reservation (kind 'rerun'), validation against the frozen manifest
//    and assembly; the result goes to `reruns` and artifacts/reruns/<id>/. builds and messages are never touched.
//  - Rebuild (korekce po vydání č. 1): the snapshot of a build (the same original messages, build_messages) with today's
//    preprocessing, prompt and profile: wait for Jev/segmentation of the snapshot (≤ PREPROCESS_WAIT_S), a new frozen input
//    in artifacts/reruns/<id>/, one editor call (kind 'rerun', budget-reserved), validation against the NEW manifest and
//    assembly with the current assembler. Recorded in `reruns` with mode 'rebuild'. builds, build_messages, messages (the
//    delta) and the published edition are never touched; the original build keeps all its artifacts.
//    At most one rerun or rebuild at a time.

export type RerunOverride = { model?: string; effort?: string; maxTokens?: number };

export interface DiagBuildRow {
  id: number; trigger: string; slotUtc: number | null; status: string; phase: string; startedAt: number; finishedAt: number | null;
  publishedAt: number | null; failReason: string | null; failDetail: string | null; snapshotCount: number | null;
  unavailableCount: number | null; incomplete: boolean; editorCallId: number | null; timings: unknown;
}

export interface EngineDiag extends Diag {
  builds(limit?: number): DiagBuildRow[];
  build(id: number): DiagBuildRow & { accounts: unknown[]; calls: unknown[]; validation: unknown | null; reruns: unknown[] };
  calls(limit?: number): unknown[];
  costs(days?: number): Array<{ day: string; kind: string; calls: number; settledMicro: number; unknownMicro: number;
    openMicro: number; overruns: number }>;
}

export interface DiagDeps {
  db: Db;
  clock: Clock;
  artifacts: ReadableArtifacts;
  runner: ModelRunner;
  editorSchema: Record<string, unknown>;
  timeoutS: number;                       // BUILD_TIMEOUT_S
  // Rebuild only (pipeline or editorModel absent → rebuild refused):
  pipeline?: TextPipeline;
  editorModel?: FrozenOrModel;
  editorInputTokenLimit?: number;
  preprocess?: Preprocessor;
  preprocessWaitS?: number;
  links?: { fetcher: LinkFetcher; key: Buffer };     // links of the HTML parts of the snapshot (korekce odkazů)
  linkFetchTimeoutS?: number;
}

const toBuildRow = (r: Record<string, unknown>): DiagBuildRow => ({
  id: r.id as number, trigger: r.trigger as string, slotUtc: r.slot_utc as number | null, status: r.status as string,
  phase: r.phase as string, startedAt: r.started_at as number, finishedAt: r.finished_at as number | null,
  publishedAt: r.published_at as number | null, failReason: r.fail_reason as string | null, failDetail: r.fail_detail as string | null,
  snapshotCount: r.snapshot_count as number | null, unavailableCount: r.unavailable_count as number | null,
  incomplete: r.incomplete === 1, editorCallId: r.editor_call_id as number | null,
  timings: r.timings_json ? JSON.parse(r.timings_json as string) : null,
});

// A rerun row left 'running' by a previous process can never finish.
export function recoverReruns(db: Db, now: number): number {
  return db.run("UPDATE reruns SET status = 'failed', finished_at = ? WHERE status = 'running'", now).changes;
}

export function createDiag(d: DiagDeps): EngineDiag {
  const { db, clock, artifacts } = d;
  const validate = createValidator(d.editorSchema);
  let rerunning = false;
  recoverReruns(db, clock.now());

  function frozenInput(buildId: number) {
    const b = getBuild(db, buildId);
    if (!b) throw new EngineError('not_found', 'build not found');
    if (!b.input_sha256) throw new EngineError('conflict', 'build has no frozen input');
    const manifest = JSON.parse(readVerified(artifacts, `builds/${buildId}/input.json`, b.input_sha256)) as InputManifest;
    return { b, manifest };
  }

  function replay(buildId: number) {
    const { b, manifest } = frozenInput(buildId);
    if (b.status !== 'published' || !b.output_sha256 || !b.view_sha256 || b.assembler_version === null || b.published_at === null) {
      throw new EngineError('conflict', 'build is not published');
    }
    const outPath = db.get<{ output_path: string | null }>('SELECT output_path FROM model_calls WHERE id = ?', b.editor_call_id)?.output_path;
    if (!outPath) throw new EngineError('not_found', 'editor output missing');
    const output = JSON.parse(readVerified(artifacts, outPath, b.output_sha256)) as EditionOutputV2;
    const assemble = ASSEMBLERS[b.assembler_version];
    if (!assemble) throw new EngineError('conflict', `assembler version ${b.assembler_version} not available`);
    const view = assemble(output, manifest, assembleMeta(db, b, b.published_at));
    const actual = sha256(canonicalJson(view));
    return { identical: actual === b.view_sha256, expected: b.view_sha256, actual };
  }

  async function rerun(buildId: number, override: RerunOverride = {}) {
    const allowed = new Set(['model', 'effort', 'maxTokens']);
    for (const k of Object.keys(override)) if (!allowed.has(k)) throw new EngineError('bad_request', `override ${k} not allowed`);
    if (override.model !== undefined && (typeof override.model !== 'string' || !override.model)) throw new EngineError('bad_request', 'invalid model');
    if (override.effort !== undefined && (typeof override.effort !== 'string' || !override.effort)) throw new EngineError('bad_request', 'invalid effort');
    if (override.maxTokens !== undefined && (!Number.isInteger(override.maxTokens) || override.maxTokens < 1)) {
      throw new EngineError('bad_request', 'invalid maxTokens');
    }
    if (rerunning) throw new EngineError('busy', 'a rerun is already running');
    const { b, manifest } = frozenInput(buildId);
    const call = db.get<{ request_path: string | null; request_sha256: string | null }>(
      'SELECT request_path, request_sha256 FROM model_calls WHERE build_id = ? AND kind = \'editor\' ORDER BY id LIMIT 1', buildId);
    if (!call?.request_path || !call.request_sha256) throw new EngineError('conflict', 'build has no frozen editor request');
    const frozen = JSON.parse(readVerified(artifacts, call.request_path, call.request_sha256)) as OrRequestBody;

    rerunning = true;
    try {
      const body: OrRequestBody = {
        ...frozen,
        ...(override.model !== undefined ? { model: override.model } : {}),
        ...(override.maxTokens !== undefined ? { max_tokens: override.maxTokens } : {}),
        reasoning: { ...frozen.reasoning, ...(override.effort !== undefined ? { effort: override.effort } : {}) },
      };
      const now = clock.now();
      const rerunId = db.run(
        `INSERT INTO reruns (build_id, override_json, status, created_at) VALUES (?, ?, 'running', ?)`,
        buildId, Object.keys(override).length ? canonicalJson(override) : null, now,
      ).lastInsertRowid;
      const dir = `reruns/${rerunId}`;
      db.run('UPDATE reruns SET artifact_dir = ? WHERE id = ?', dir, rerunId);

      const ctrl = new AbortController();
      const timer = clock.setTimeout(() => ctrl.abort(new DOMException('rerun deadline', 'TimeoutError')), d.timeoutS * 1000);
      let status: 'ok' | 'invalid' | 'failed' = 'failed';
      let callId: number | null = null;
      let outputSha: string | null = null;
      let viewSha: string | null = null;
      try {
        const out = await d.runner.runOpenRouter('rerun', body, { rerunId, signal: ctrl.signal, artifactDir: dir });
        callId = out.callId;
        if (out.status === 'ok') {
          const outPath = db.get<{ output_path: string | null }>('SELECT output_path FROM model_calls WHERE id = ?', out.callId)?.output_path;
          const bytes = outPath ? readFileSync(artifacts.absPath(outPath)) : null;
          if (bytes) {
            outputSha = sha256(bytes);
            const v = validate(JSON.parse(bytes.toString('utf8')), manifest, out.result?.stopReason ?? null);
            artifacts.writeJson(`${dir}/validation.json`, { ok: v.ok, errors: v.errors, diagnostics: v.diagnostics });
            if (v.ok) {
              const view = ASSEMBLERS[b.assembler_version ?? 1](v.output, manifest, assembleMeta(db, b, b.published_at ?? now));
              viewSha = artifacts.writeJson(`${dir}/view.json`, view).sha256;
              status = 'ok';
            } else {
              status = 'invalid';
            }
          }
        } else if (out.status === 'invalid_json' || out.status === 'truncated') {
          status = 'invalid';
        }
      } finally {
        clock.clearTimeout(timer);
        db.run(
          `UPDATE reruns SET status = ?, call_id = ?, output_sha256 = ?, view_sha256 = ?, finished_at = ? WHERE id = ?`,
          status, callId, outputSha, viewSha, clock.now(), rerunId,
        );
      }
      return { rerunId, status };
    } finally {
      rerunning = false;
    }
  }

  async function rebuild(buildId: number) {
    const { pipeline, editorModel } = d;
    if (!pipeline || !editorModel) throw new EngineError('conflict', 'rebuild is not configured');
    if (rerunning) throw new EngineError('busy', 'a rerun is already running');
    const b = getBuild(db, buildId);
    if (!b) throw new EngineError('not_found', 'build not found');
    if (b.status === 'building') throw new EngineError('conflict', 'build is still running');
    const n = db.get<{ n: number }>('SELECT count(*) AS n FROM build_messages WHERE build_id = ?', buildId)?.n ?? 0;
    if (n === 0 || n !== b.snapshot_count) throw new EngineError('conflict', 'build has no snapshot');

    rerunning = true;
    try {
      const t0 = clock.now();
      const rerunId = db.run(
        "INSERT INTO reruns (build_id, mode, status, created_at) VALUES (?, 'rebuild', 'running', ?)", buildId, t0,
      ).lastInsertRowid;
      const dir = `reruns/${rerunId}`;
      db.run('UPDATE reruns SET artifact_dir = ? WHERE id = ?', dir, rerunId);
      const deadlineAt = t0 + d.timeoutS * 1000;
      const ctrl = new AbortController();
      const timer = clock.setTimeout(() => ctrl.abort(new DOMException('rebuild deadline', 'TimeoutError')), d.timeoutS * 1000);
      const timings: Record<string, unknown> = {};
      let status: 'ok' | 'invalid' | 'failed' = 'failed';
      let callId: number | null = null;
      let inputSha: string | null = null;
      let configSha: string | null = null;
      let outputSha: string | null = null;
      let viewSha: string | null = null;
      try {
        const linksP: Promise<LinkFetchResult> | null = d.links
          ? d.links.fetcher.fetch(db.all<{ seq: number; account: string; gmailId: string; contentStatus: string }>(
            `SELECT m.seq, m.account, m.gmail_id AS gmailId, c.status AS contentStatus
               FROM build_messages bm JOIN messages m ON m.seq = bm.message_seq JOIN message_content c ON c.seq = m.seq
              WHERE bm.build_id = ? ORDER BY bm.ref_n`, buildId),
          { deadlineAt: Math.min(deadlineAt, clock.now() + (d.linkFetchTimeoutS ?? 60) * 1000), signal: ctrl.signal })
          : null;
        if (d.preprocess) {
          const t = clock.now();
          const report = await d.preprocess.settle(buildId, { maxWaitMs: (d.preprocessWaitS ?? 0) * 1000, deadlineAt, signal: ctrl.signal });
          timings.preprocessing = report;
          artifacts.writeJson(`${dir}/preprocess.json`, report);
          timings.preprocessMs = clock.now() - t;
        }
        const links = linksP ? await linksP : null;
        if (links) {
          timings.links = links.report;
          artifacts.writeJson(`${dir}/links.json`, links.report);
        }
        if (ctrl.signal.aborted) throw new EngineError('conflict', 'rebuild deadline reached');
        const accs = buildAccounts(db, buildId);
        const policy = activePolicy(db);                                 // today's prompt and profile versions
        const fr = freeze({ db, artifacts, pipeline }, b, {
          label: labelOf(b.trigger, b.slot_utc), at: b.started_at, dir,
          accounts: accs.map((a) => a.account), unsynced: accs.filter((a) => !a.synced).map((a) => a.account),
          ...(links && d.links ? { links: { bySeq: links.bySeq, key: d.links.key } } : {}),
          ...(policy ? { policy } : {}),
        });
        timings.metrics = fr.metrics;
        timings.artifacts = fr.refs;
        inputSha = fr.refs.input.sha256;
        const body = editorBody(fr.input, editorModel, d.editorSchema);
        configSha = orConfigSha(body);
        if (d.editorInputTokenLimit !== undefined && fr.input.estTokens > d.editorInputTokenLimit) {
          timings.failed = 'input_too_large';
        } else {
          const t = clock.now();
          const out = await d.runner.runOpenRouter('rerun', body, { rerunId, signal: ctrl.signal, artifactDir: dir });
          timings.editorMs = clock.now() - t;
          timings.call = out.status;
          callId = out.callId;
          if (out.status === 'ok') {
            const outPath = db.get<{ output_path: string | null }>('SELECT output_path FROM model_calls WHERE id = ?', out.callId)?.output_path;
            const bytes = outPath ? readFileSync(artifacts.absPath(outPath)) : null;
            if (bytes) {
              outputSha = sha256(bytes);
              const v = validate(JSON.parse(bytes.toString('utf8')), fr.input.manifest, out.result?.stopReason ?? null);
              artifacts.writeJson(`${dir}/validation.json`, { ok: v.ok, errors: v.errors, diagnostics: v.diagnostics });
              if (v.ok) {
                const view = ASSEMBLERS[ASSEMBLER_VERSION](v.output, fr.input.manifest, assembleMeta(db, b, b.published_at ?? clock.now()));
                viewSha = artifacts.writeJson(`${dir}/view.json`, view).sha256;
                status = 'ok';
              } else {
                status = 'invalid';
              }
            }
          } else if (out.status === 'invalid_json' || out.status === 'truncated') {
            status = 'invalid';
          }
        }
      } catch (e) {
        // Technical facts only: error messages can quote input (e.g. a JSON SyntaxError).
        timings.error = e instanceof EngineError ? e.message.slice(0, 200) : (e as Error)?.name ?? 'Error';
      } finally {
        clock.clearTimeout(timer);
        timings.total = clock.now() - t0;
        db.run(
          `UPDATE reruns SET status = ?, call_id = ?, input_sha256 = ?, config_sha256 = ?, output_sha256 = ?, view_sha256 = ?,
                  timings_json = ?, finished_at = ? WHERE id = ?`,
          status, callId, inputSha, configSha, outputSha, viewSha, JSON.stringify(timings), clock.now(), rerunId,
        );
        try {
          artifacts.writeJson(`${dir}/timings.json`, { status, ...timings });
        } catch {
          // diagnostic only
        }
      }
      return { rerunId, status };
    } finally {
      rerunning = false;
    }
  }

  return {
    replay,
    rerun,
    rebuild,

    builds(limit = 50) {
      return db.all<Record<string, unknown>>('SELECT * FROM builds ORDER BY id DESC LIMIT ?', Math.max(1, Math.min(500, limit))).map(toBuildRow);
    },

    build(id) {
      const r = db.get<Record<string, unknown>>('SELECT * FROM builds WHERE id = ?', id);
      if (!r) throw new EngineError('not_found', 'build not found');
      let validation: unknown = null;
      try {
        validation = JSON.parse(readFileSync(artifacts.absPath(`builds/${id}/validation.json`), 'utf8'));
      } catch {
        validation = null;
      }
      return {
        ...toBuildRow(r),
        accounts: db.all('SELECT account, synced, status, error, history_id, last_ok_at FROM build_accounts WHERE build_id = ? ORDER BY account', id),
        calls: db.all(`SELECT id, kind, status, error, http_status, stop_reason, served_model, served_provider, service_tier, started_at,
                              first_token_at, finished_at, input_tokens, output_tokens, reasoning_tokens, cost_micro
                         FROM model_calls WHERE build_id = ? ORDER BY id`, id),
        validation,
        reruns: db.all<Record<string, unknown> & { timings_json: string | null }>(
          `SELECT id, mode, override_json, status, call_id, input_sha256, output_sha256, view_sha256, created_at, finished_at, timings_json
             FROM reruns WHERE build_id = ? ORDER BY id`, id)
          .map(({ timings_json, ...x }) => ({ ...x, timings: timings_json ? JSON.parse(timings_json) : null })),
      };
    },

    calls(limit = 100) {
      return db.all(`SELECT id, kind, build_id, rerun_id, message_seq, model, endpoint, status, error, http_status, stop_reason,
                            started_at, first_token_at, finished_at, input_tokens, cached_tokens, output_tokens, reasoning_tokens,
                            cost_micro, budget_id
                       FROM model_calls ORDER BY id DESC LIMIT ?`, Math.max(1, Math.min(1000, limit)));
    },

    costs(days = 7) {
      return db.all<{ day: string; kind: string; calls: number; settledMicro: number; unknownMicro: number; openMicro: number; overruns: number }>(
        `SELECT day, kind, count(*) AS calls,
                coalesce(sum(CASE WHEN status = 'settled' THEN actual_micro END), 0) AS settledMicro,
                coalesce(sum(CASE WHEN status = 'unknown' THEN reserved_micro END), 0) AS unknownMicro,
                coalesce(sum(CASE WHEN status = 'open' THEN reserved_micro END), 0) AS openMicro,
                sum(overrun) AS overruns
           FROM budget_ledger WHERE day IN (SELECT DISTINCT day FROM budget_ledger ORDER BY day DESC LIMIT ?)
          GROUP BY day, kind ORDER BY day DESC, kind`,
        Math.max(1, Math.min(366, days)),
      );
    },
  };
}
