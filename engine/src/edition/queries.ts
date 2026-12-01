import { EngineError } from '../errors.ts';
import { MESSAGE_COLUMNS, toRaw, type MessageRow } from '../work/shared.ts';
import { AUTH_TYPE } from '../work/jevWorker.ts';
import { HANDLED_MESSAGE_SQL } from './done.ts';
import type {
  AccountStatus, ArtifactRef, AuthDetailDto, AuthMessageDto, BootstrapDto, Budget, BuildPhase, Clock, Db, DoneArchive, DoneMessageDto,
  DoneRestore, DoneSourceDto, DoneStatus, EditionListItem, EditionQueries, IncomingDto,
  EditionView, FailReason, InputManifest, MessageState, Ms, ResearchStatusDto, SourceDetailDto, SourceRow, StatusDto, TextPipeline,
} from '../types.ts';
import { citedBy, gmailUrl, parseSourceRef, safeHref, toSegs, viewSource } from './assemble.ts';
import { getBuild, labelOf, type BuildRow, type PreparedArtifact } from './freeze.ts';
import { readVerified, type ReadableArtifacts } from './publish.ts';
import { withItemNumbers } from './items.ts';

// Read side for the REST API (architecture §12). Editions are visible for EDITION_TTL_H after publication; afterwards
// `expired` (410) without any effect on the delta. Message text is served only from the frozen, masked artifacts of an
// edition; authentication codes only on the explicit local detail (never stored, never in a list).

export interface QueryDeps {
  db: Db;
  clock: Clock;
  artifacts: ReadableArtifacts;
  budget: Pick<Budget, 'today'>;
  pipeline: Pick<TextPipeline, 'prepare' | 'extractAuthSecrets' | 'isAuthSubject'>;
  nextSlot: () => { utc: Ms; label: string };
  nextRetry?: () => { at: Ms; buildId: number } | null;
  research?: () => ResearchStatusDto;       // V0.2 "Zjisti víc" (late-bound: composed after the queries)
  config: { editionTtlH: number; authWindowH: number; jevEnabled: boolean };
}

export interface EngineQueries extends EditionQueries {
  manifest(id: number): InputManifest;     // frozen manifest of a visible edition (feedback validation)
}

const H = 3_600_000;
const INCOMING_LIMIT = 200;                // V0.2 "Příchozí pošta": newest first; total counts all
// Jev's latest successful verdict on the message (null = none yet).
const JEV_TYPE_SQL = `(SELECT message_type FROM jev_results WHERE message_seq = m.seq AND status = 'ok' ORDER BY id DESC LIMIT 1)`;

// Readers of the immutable artifacts of a published build (sha256-verified). They do not check visibility: the caller
// decides (edition queries: the EDITION_TTL_H window; saved items: only what the reader saved, see saved.ts).
export const readBuildView = (artifacts: ReadableArtifacts, b: BuildRow): EditionView =>
  JSON.parse(readVerified(artifacts, `builds/${b.id}/view.json`, b.view_sha256!)) as EditionView;
export const readBuildManifest = (artifacts: ReadableArtifacts, b: BuildRow): InputManifest =>
  JSON.parse(readVerified(artifacts, `builds/${b.id}/input.json`, b.input_sha256!)) as InputManifest;
// prepared.json is not a builds column: its ref (path, sha256, bytes) is recorded with the build metrics at freeze.
export function readPrepared(artifacts: ReadableArtifacts, b: BuildRow): PreparedArtifact {
  const t = b.timings_json ? JSON.parse(b.timings_json) as { artifacts?: { prepared?: ArtifactRef } } : {};
  const ref = t.artifacts?.prepared;
  if (!ref) throw new EngineError('not_found', 'prepared artifact not recorded');
  return JSON.parse(artifacts.read(ref)) as PreparedArtifact;
}

// Masked source detail (#n or snippet #n.k) from the frozen manifest and prepared (masked, secret-redacted) texts.
export function sourceDetail(artifacts: ReadableArtifacts, b: BuildRow, ref: string): SourceDetailDto {
  const manifest = readBuildManifest(artifacts, b);
  const p = parseSourceRef(ref);
  const r = p ? manifest.refs.find((x) => x.n === p.n) : undefined;
  if (!p || !r) throw new EngineError('not_found', 'source not found');
  const prepared = readPrepared(artifacts, b)[String(r.n)];
  if (!prepared) throw new EngineError('not_found', 'source not found');
  let range: SourceDetailDto['range'] = null;
  if (p.k !== null) {
    const s = prepared.snippets?.find((x) => x.k === p.k);
    if (!s) throw new EngineError('not_found', 'snippet not found');
    range = { start: s.start, end: s.end };
  }
  return { ...viewSource(ref, manifest), subjectSegs: toSegs(prepared.subject, manifest.links), body: toSegs(prepared.body, manifest.links), range };
}

export function createQueries(d: QueryDeps): EngineQueries {
  const { db, clock, artifacts } = d;
  const ttl = () => d.config.editionTtlH * H;

  function visible(id: number): BuildRow {
    const b = Number.isInteger(id) ? getBuild(db, id) : undefined;
    if (!b || b.status !== 'published' || b.published_at === null || !b.view_sha256 || !b.input_sha256) {
      throw new EngineError('not_found', 'edition not found');
    }
    if (b.published_at <= clock.now() - ttl()) throw new EngineError('expired', 'edition expired');
    return b;
  }

  const readView = (b: BuildRow): EditionView => readBuildView(artifacts, b);
  const readManifest = (b: BuildRow): InputManifest => readBuildManifest(artifacts, b);

  function authRows(): Array<MessageRow & { jev_type: string }> {
    const since = clock.now() - d.config.authWindowH * H;
    return db.all<MessageRow & { jev_type: string }>(
      `SELECT ${MESSAGE_COLUMNS}, j.message_type AS jev_type
         FROM messages m JOIN message_content c ON c.seq = m.seq
         JOIN jev_results j ON j.id = (SELECT max(id) FROM jev_results WHERE message_seq = m.seq AND status = 'ok')
        WHERE j.message_type = ? AND m.internal_date >= ? AND c.status = 'ok' AND NOT ${HANDLED_MESSAGE_SQL}
        ORDER BY m.internal_date DESC, m.seq DESC`,
      AUTH_TYPE, since,
    );
  }

  function authDto(r: MessageRow): AuthMessageDto {
    // Lists never show codes: sender and subject go through the same masking as the editor input.
    const p = d.pipeline.prepare(toRaw(r), { isAuth: true });
    return { account: r.account, gmailId: r.gmail_id, receivedAt: r.internal_date, from: p.from, subject: p.subject };
  }

  // Lists of single messages (incoming, handled): subject and sender masked like the login panel. A message counts as
  // authentication ("kód") when Jev said so or its subject already looks like one; until Jev gave any verdict it is
  // masked as one too, so a bare code ("Instagram: 482913") never shows.
  function listed(r: MessageRow & { jev_type: string | null }) {
    const auth = r.jev_type === AUTH_TYPE || d.pipeline.isAuthSubject(r.subject);
    const p = d.pipeline.prepare(toRaw(r), { isAuth: auth || r.jev_type === null });
    return { account: r.account, gmailId: r.gmail_id, receivedAt: r.internal_date, from: p.from, subject: p.subject, auth };
  }

  // Numbers only (no mail text): changes when a message arrives, its content arrives, an edition consumes the queue or
  // a message operation changes. The UI re-reads the lists when it changes (status is pushed only on change).
  function incomingRev(): string {
    const q = db.get<{ seq: number; pending: number; retrying: number }>(
      `SELECT coalesce(max(m.seq), 0) AS seq, coalesce(sum(m.state = 'pending'), 0) AS pending,
              coalesce(sum(m.state = 'pending' AND c.status = 'retrying'), 0) AS retrying
         FROM messages m LEFT JOIN message_content c ON c.seq = m.seq`)!;
    const jev = db.get<{ id: number }>('SELECT coalesce(max(id), 0) AS id FROM jev_results')!.id;   // a verdict changes masking and the badge
    const o = db.get<{ n: number; at: number; st: number }>(
      `SELECT count(*) AS n, coalesce(max(updated_at), 0) AS at, coalesce(sum(id * length(status)), 0) AS st
         FROM done_ops WHERE kind = 'message'`)!;
    return `${q.seq}:${q.pending}:${q.retrying}:${jev}:${o.n}.${o.at}.${o.st}`;
  }

  const retryOf = (buildId: number): Ms | null => {
    const r = d.nextRetry?.() ?? null;
    return r && r.buildId === buildId ? r.at : null;
  };

  return {
    status(): StatusDto {
      const accounts = db.all<{ account: string; status: AccountStatus; last_ok_at: number | null; error: string | null }>(
        'SELECT account, status, last_ok_at, error FROM accounts ORDER BY account');
      const counts = db.get<{ pending: number; unavailable: number; historical: number }>(
        `SELECT coalesce(sum(m.state = 'pending'), 0) AS pending,
                coalesce(sum(m.state = 'pending' AND c.status = 'retrying'), 0) AS unavailable,
                coalesce(sum(m.state = 'historical'), 0) AS historical
           FROM messages m LEFT JOIN message_content c ON c.seq = m.seq`)!;
      const boot = db.get<{ status: BootstrapDto['status'] }>('SELECT status FROM bootstrap WHERE id = 1')?.status ?? 'none';
      const active = db.get<{ id: number; phase: BuildPhase; started_at: number; deadline_at: number }>(
        "SELECT id, phase, started_at, deadline_at FROM builds WHERE status = 'building'");
      // The last failure is shown until a later build ends successfully (published or empty).
      const fail = db.get<{ id: number; fail_reason: FailReason; finished_at: number | null; started_at: number }>(
        `SELECT id, fail_reason, finished_at, started_at FROM builds WHERE status = 'failed'
           AND id > coalesce((SELECT max(id) FROM builds WHERE status IN ('published', 'empty')), 0)
         ORDER BY id DESC LIMIT 1`);
      return {
        serverNow: clock.now(),
        accounts: accounts.map((a) => ({ account: a.account, status: a.status, lastOkAt: a.last_ok_at, error: a.error })),
        pending: counts.pending,
        unavailable: counts.unavailable,
        historical: counts.historical,
        bootstrap: boot,
        activeBuild: active ? { id: active.id, phase: active.phase, startedAt: active.started_at, deadlineAt: active.deadline_at } : null,
        lastFailure: fail ? { buildId: fail.id, reason: fail.fail_reason, at: fail.finished_at ?? fail.started_at,
          retryAt: retryOf(fail.id) } : null,
        budget: d.budget.today(),
        nextSlot: d.nextSlot(),
        jevEnabled: d.config.jevEnabled,
        incomingRev: incomingRev(),
        ...(d.research ? { research: d.research() } : {}),
      };
    },

    list(): EditionListItem[] {
      return db.all<{ id: number; published_at: number; trigger: 'scheduled' | 'adhoc'; slot_utc: number | null;
        snapshot_count: number; incomplete: number }>(
        `SELECT id, published_at, trigger, slot_utc, snapshot_count, incomplete FROM builds
          WHERE status = 'published' AND published_at > ? ORDER BY published_at DESC, id DESC`,
        clock.now() - ttl(),
      ).map((b) => ({ id: b.id, publishedAt: b.published_at, label: labelOf(b.trigger, b.slot_utc), trigger: b.trigger,
        messageCount: b.snapshot_count, incomplete: b.incomplete === 1 }));
    },

    view(id) {
      return withItemNumbers(db, readView(visible(id)));
    },

    manifest(id) {
      return readManifest(visible(id));
    },

    sources(id): SourceRow[] {
      const b = visible(id);
      const view = readView(b);
      const manifest = readManifest(b);
      const cited = citedBy(view);
      return manifest.refs.map((r) => ({
        ...viewSource(`#${r.n}`, manifest),
        citedBy: cited.get(r.n) ?? [],
        snippets: r.snippets ? r.snippets.length : null,
      }));
    },

    source(id, ref): SourceDetailDto {
      return sourceDetail(artifacts, visible(id), ref);
    },

    authMessages(): AuthMessageDto[] {
      return authRows().map(authDto);
    },

    incoming(): IncomingDto {
      const where = `m.state = 'pending' AND NOT ${HANDLED_MESSAGE_SQL}`;
      const total = db.get<{ n: number }>(`SELECT count(*) AS n FROM messages m WHERE ${where}`)!.n;
      const rows = db.all<MessageRow & { jev_type: string | null }>(
        `SELECT ${MESSAGE_COLUMNS}, ${JEV_TYPE_SQL} AS jev_type FROM messages m JOIN message_content c ON c.seq = m.seq
          WHERE ${where} ORDER BY m.internal_date DESC, m.seq DESC LIMIT ?`, INCOMING_LIMIT);
      return { total, items: rows.map((r) => ({ ...listed(r), content: r.content_status as 'ok' | 'retrying' | 'failed' })) };
    },

    doneMessages(): DoneMessageDto[] {
      const since = clock.now() - d.config.authWindowH * H;
      const rows = db.all<MessageRow & { jev_type: string | null; status: DoneStatus; created_at: number; updated_at: number;
        archive: DoneArchive; restore: DoneRestore | null; error: string | null; error_code: DoneSourceDto['errorCode'] }>(
        `SELECT ${MESSAGE_COLUMNS}, ${JEV_TYPE_SQL} AS jev_type, o.status, o.created_at, o.updated_at,
                x.archive, x.restore, x.error, x.error_code
           FROM done_ops o JOIN done_op_messages x ON x.op_id = o.id
           JOIN messages m ON m.account = o.account AND m.gmail_id = o.gmail_id JOIN message_content c ON c.seq = m.seq
          WHERE o.kind = 'message' AND o.status <> 'undone' AND o.created_at >= ?
          ORDER BY o.created_at DESC, o.id DESC`, since);
      return rows.map((r) => ({ ...listed(r), status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
        archive: r.archive, restore: r.restore, error: r.error, errorCode: r.error_code }));
    },

    authDetail(account, gmailId): AuthDetailDto {
      const r = authRows().find((x) => x.account === account && x.gmail_id === gmailId);
      if (!r) throw new EngineError('not_found', 'authentication message not found');
      // Extracted at request time from the local original; nothing is stored. Only safe schemes are returned.
      const s = d.pipeline.extractAuthSecrets(toRaw(r));
      const links = s.links.flatMap((l) => {
        const href = safeHref(l.href);
        return href ? [{ href, sensitive: l.sensitive }] : [];
      });
      return { ...authDto(r), codes: s.codes, links, gmailUrl: gmailUrl(r.account, r.gmail_id) };
    },
  };
}

export type { MessageState };
