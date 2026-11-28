import { offsetMs } from '../prague.ts';
import { MESSAGE_COLUMNS, toRaw, type MessageRow } from '../work/shared.ts';
import { AUTH_TYPE } from '../work/jevWorker.ts';
import type { ExtractedLink } from '../text/links.ts';
import { prepareHtmlLinks } from '../text/prepare.ts';
import type {
  ArtifactRef, ArtifactStore, Db, EditorInput, EditorMessageInput, FallbackReason, InputManifest, Ms, PreparedMessage,
  EditorPolicy, RawMessage, Snippet, TextPipeline,
} from '../types.ts';
import type { AssembleMeta } from './assemble.ts';

// Phase "freeze" of a build (architecture §8.3, §10.3): the immutable snapshot (build_messages) → prepared messages
// (masking, secret redaction) → T22/C snippets from the segmentation cache, otherwise a fallback with a reason →
// the exact editor input. Everything is written as write-once artifacts before the editor is called.

export interface SnapshotRow extends MessageRow { ref_n: number; jev_type: string | null; jev_multi: string | null }

export function loadSnapshot(db: Db, buildId: number): SnapshotRow[] {
  return db.all<SnapshotRow>(
    `SELECT ${MESSAGE_COLUMNS}, b.ref_n,
            j.message_type AS jev_type, j.multiple_topics AS jev_multi
       FROM build_messages b JOIN messages m ON m.seq = b.message_seq JOIN message_content c ON c.seq = m.seq
       LEFT JOIN jev_results j ON j.id = (SELECT max(id) FROM jev_results WHERE message_seq = m.seq AND status = 'ok')
      WHERE b.build_id = ? ORDER BY b.ref_n`,
    buildId,
  );
}

export interface SegLookup { status: 'ok' | 'invalid' | 'error'; cuts_json: string | null }

// Snippets of one message or the reason why it goes to the editor whole (spec §4.2: never omitted).
export function segmentationOf(pipeline: Pick<TextPipeline, 'segmenterInput' | 'checkCuts'>,
  lookup: (inputSha: string, configSha: string) => SegLookup | undefined,
  raw: RawMessage, prepared: PreparedMessage, jev: { type: string | null; multi: string | null } | null):
  { snippets: Snippet[] | null; fallback: FallbackReason | null } {
  if (raw.contentStatus === 'failed') return { snippets: null, fallback: 'content_failed' };
  if (prepared.leak !== 'ok') return { snippets: null, fallback: 'leak' };
  if (!jev) return { snippets: null, fallback: 'jev_missing' };
  if (!(jev.type === 'Newsletter' && jev.multi === 'Ano')) return { snippets: null, fallback: 'not_candidate' };
  let si;
  try {
    si = pipeline.segmenterInput(prepared);
  } catch {
    return { snippets: null, fallback: 'seg_error' };
  }
  const row = lookup(si.inputSha256, si.configSha256);
  if (!row) return { snippets: null, fallback: 'seg_pending' };
  if (row.status === 'invalid') return { snippets: null, fallback: 'seg_invalid' };
  if (row.status === 'error') return { snippets: null, fallback: 'seg_error' };
  let cuts: unknown;
  try {
    cuts = JSON.parse(row.cuts_json ?? 'null');
  } catch {
    return { snippets: null, fallback: 'stale' };
  }
  const check = pipeline.checkCuts(prepared, { cuts });
  return check.ok ? { snippets: check.snippets, fallback: null } : { snippets: null, fallback: 'stale' };
}

// Label of the edition (editor context and UI eyebrow): 07:00 → ranní, 15:00 → odpolední, ad hoc → mimořádné.
export function labelOf(trigger: string, slotUtc: Ms | null): string {
  if (trigger !== 'scheduled' || slotUtc === null) return 'mimořádné';
  const hour = Math.floor((((slotUtc + offsetMs(slotUtc)) % 86_400_000) + 86_400_000) % 86_400_000 / 3_600_000);
  return hour < 12 ? 'ranní' : 'odpolední';
}

export const INCOMPLETE_REASON: Readonly<Record<string, string>> = Object.freeze({
  needs_reauth: 'vypršela autorizace',
  sync_timeout: 'synchronizace nestihla doběhnout',
  error: 'synchronizace selhala',
});

export interface BuildRow {
  id: number; trigger: 'scheduled' | 'adhoc'; slot_utc: number | null; status: string; phase: string; boot_id: string;
  started_at: number; deadline_at: number; finished_at: number | null; published_at: number | null; fail_reason: string | null;
  fail_detail: string | null; snapshot_count: number | null; unavailable_count: number | null; incomplete: number;
  artifact_dir: string | null; config_sha256: string | null; input_sha256: string | null; output_sha256: string | null;
  view_sha256: string | null; assembler_version: number | null; editor_call_id: number | null; timings_json: string | null;
  prompt_version_id?: number | null; profile_version_id?: number | null;   // schema v9: versions pinned at the start
}

export interface BuildAccountRow { account: string; synced: number; status: string; error: string | null;
  history_id: string | null; last_ok_at: number | null }

export const getBuild = (db: Db, id: number): BuildRow | undefined => db.get<BuildRow>('SELECT * FROM builds WHERE id = ?', id);

export const buildAccounts = (db: Db, id: number): BuildAccountRow[] =>
  db.all<BuildAccountRow>('SELECT account, synced, status, error, history_id, last_ok_at FROM build_accounts WHERE build_id = ? ORDER BY account', id);

// Assembler meta, derived only from the DB rows of the build (replay reconstructs it identically).
export function assembleMeta(db: Db, b: BuildRow, publishedAt: Ms): AssembleMeta {
  const accs = buildAccounts(db, b.id);
  return {
    buildId: b.id,
    publishedAt,
    label: labelOf(b.trigger, b.slot_utc),
    trigger: b.trigger,
    messageCount: b.snapshot_count ?? 0,
    accounts: accs.map((a) => a.account),
    incompleteAccounts: accs.filter((a) => !a.synced)
      .map((a) => ({ account: a.account, reason: INCOMPLETE_REASON[a.error === 'sync_timeout' ? 'sync_timeout' : a.status] ?? INCOMPLETE_REASON.error })),
    unavailableCount: b.unavailable_count ?? 0,
  };
}

// prepared.json: per message the texts with GLOBAL [URLn] tokens (source panel) and snippet ranges converted to the
// coordinates of that renumbered body (manifest snippet ranges are in the local prepared body).
export interface PreparedArtifact {
  [n: string]: { from: string; subject: string; body: string; snippets: Snippet[] | null };
}

function linkBase(manifest: InputManifest, n: number): number {
  for (const [key, e] of Object.entries(manifest.links)) if (e.n === n) return Number(key.slice(3)) - e.local;
  return 0;
}

export function preparedArtifact(input: EditorInput, locals: Map<number, PreparedMessage>): PreparedArtifact {
  const out: PreparedArtifact = {};
  for (const r of input.manifest.refs) {
    const p = input.prepared[r.n];
    const local = locals.get(r.n);
    let snippets: Snippet[] | null = null;
    if (r.snippets && local) {
      const base = linkBase(input.manifest, r.n);
      const conv = (i: number) => local.body.slice(0, i).replace(/\[URL(\d+)\]/g, (_a, k: string) => `[URL${base + Number(k)}]`).length;
      snippets = r.snippets.map((s) => ({ k: s.k, start: conv(s.start), end: conv(s.end) }));
    }
    out[String(r.n)] = { from: p.from, subject: p.subject, body: p.body, snippets };
  }
  return out;
}

export interface FreezeResult {
  input: EditorInput;
  refs: { snapshot: ArtifactRef; prepared: ArtifactRef; input: ArtifactRef; system: ArtifactRef; user: ArtifactRef };
  metrics: { messages: number; snippets: number; segmented: number; fallbacks: Partial<Record<FallbackReason, number>>;
    inputBytes: number; estTokens: number; links: number; htmlLinks: number; htmlLinksDropped: number };
}

export interface FreezeDeps {
  db: Db;
  artifacts: ArtifactStore;
  pipeline: TextPipeline;
}

// `dir` defaults to the build's artifact directory; a diagnostic rebuild freezes the same snapshot into its own directory.
// `links`: the temporary map of links read from the HTML parts of the originals (edition/links.ts) and the HMAC key;
// without it (Gmail unavailable, tests, replay) the input has only the links of the text.
// `policy` (V0.2 "Kalibrace redakce"): prompt and profile versions of policy_versions; absent → the frozen files.
export function freeze(d: FreezeDeps, b: BuildRow,
  args: { label: string; at: Ms; accounts: string[]; unsynced: string[]; dir?: string;
    links?: { bySeq: Map<number, ExtractedLink[]>; key: Buffer }; policy?: EditorPolicy }): FreezeResult {
  const rows = loadSnapshot(d.db, b.id);
  const lookup = (i: string, c: string) => d.db.get<SegLookup>(
    'SELECT status, cuts_json FROM segmentations WHERE input_sha256 = ? AND config_sha256 = ?', i, c);
  const messages: EditorMessageInput[] = [];
  const locals = new Map<number, PreparedMessage>();
  const fallbacks: Partial<Record<FallbackReason, number>> = {};
  let htmlLinksDropped = 0;
  for (const r of rows) {
    const raw = toRaw(r);
    const isAuth = r.jev_type === AUTH_TYPE || d.pipeline.isAuthSubject(raw.subject);
    const prepared = d.pipeline.prepare(raw, { isAuth });
    const jev = r.jev_type === null && r.jev_multi === null ? null : { type: r.jev_type, multi: r.jev_multi };
    const seg = segmentationOf(d.pipeline, lookup, raw, prepared, jev);
    const extracted = args.links?.bySeq.get(r.seq);
    let htmlLinks = null;
    if (extracted && args.links) {
      const h = prepareHtmlLinks(raw, { isAuth }, extracted, args.links.key);
      htmlLinks = h.links;
      htmlLinksDropped += h.dropped;
    }
    messages.push({ n: r.ref_n, raw, prepared, snippets: seg.snippets, fallback: seg.fallback, htmlLinks });
    locals.set(r.ref_n, prepared);
  }
  const input = d.pipeline.editorInput({
    label: args.label, at: args.at, accounts: args.accounts, unsyncedAccounts: args.unsynced, messages,
    ...(args.policy ? { policy: args.policy } : {}),
  });

  // Technical completeness: the editor input covers exactly the snapshot (spec §6.3).
  const snap = rows.map((r) => `${r.ref_n}:${r.seq}`).join(',');
  const man = input.manifest.refs.map((r) => `${r.n}:${r.seq}`).join(',');
  if (snap !== man || rows.length !== (b.snapshot_count ?? -1)) throw new IntegrityError('editor input does not match the snapshot');

  for (const r of input.manifest.refs) if (r.fallback) fallbacks[r.fallback] = (fallbacks[r.fallback] ?? 0) + 1;
  const dir = args.dir ?? `builds/${b.id}`;
  const snapshot = d.artifacts.writeJson(`${dir}/snapshot.json`, {
    buildId: b.id, at: args.at, accounts: buildAccounts(d.db, b.id),
    messages: rows.map((r) => ({ n: r.ref_n, seq: r.seq, account: r.account, gmailId: r.gmail_id, internalDate: r.internal_date,
      contentStatus: r.content_status, textExtractionVersion: r.text_extraction_version ?? 1 })),
    unavailableCount: b.unavailable_count, incomplete: b.incomplete === 1,
  });
  const prepared = d.artifacts.writeJson(`${dir}/prepared.json`, preparedArtifact(input, locals));
  const inputRef = d.artifacts.writeJson(`${dir}/input.json`, input.manifest);
  const system = d.artifacts.writeText(`${dir}/system.md`, input.system);
  const user = d.artifacts.writeText(`${dir}/user.md`, input.user);
  return {
    input,
    refs: { snapshot, prepared, input: inputRef, system, user },
    metrics: {
      messages: rows.length,
      snippets: input.manifest.refs.reduce((a, r) => a + (r.snippets?.length ?? 0), 0),
      segmented: input.manifest.refs.filter((r) => r.snippets).length,
      fallbacks,
      inputBytes: system.bytes + user.bytes,
      estTokens: input.estTokens,
      links: Object.keys(input.manifest.links).length,
      htmlLinks: Object.values(input.manifest.links).filter((l) => l.id).length,
      htmlLinksDropped,
    },
  };
}

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrityError';
  }
}
