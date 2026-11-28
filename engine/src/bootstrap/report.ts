import { dayKey, addDays, slotUtc } from '../prague.ts';
import type { AccountStatus, AccountSyncResult, Db, Ms } from '../types.ts';

// Activation report (architecture §7 point 3). Ids, times and counts only, never message text.
// The proposed boundary is a proposal: it is never confirmed automatically.

export const REPORT_VERSION = 1;
// T20: 60 messages took 249–426 s against the 600 s build timeout (bootstrap inventory B.6 R1).
export const T20_SAFE_MESSAGES = 60;
// Per-message overhead of the editor input format v1 (header lines, fence) in bytes, conservative.
const MESSAGE_OVERHEAD_BYTES = 400;

export interface T20Source { corpus: string; sha256: string; count: number; from: Ms; cutoff: Ms }

export interface BoundaryEstimate {
  boundary: Ms;
  boundaryIso: string;
  label: string;                          // 't20_end' or Prague day of a 07:00 slot
  deltaMessages: number;                  // pending with internal_date >= boundary
  becomeHistorical: number;               // pending with internal_date < boundary
  contentUnavailable: number;             // of deltaMessages: content not (yet) fetched
  inputBytes: number;                     // upper bound: UTF-8 bytes of from + subject + body + overhead
  estTokens: number;                      // bytes / 2 (EDITOR_INPUT_TOKEN_LIMIT convention, §15.5)
  warnings: Array<'timeout_risk' | 'context_limit'>;
}

export interface BootstrapReport {
  version: number;
  generatedAt: Ms;
  activationFrom: Ms;
  t20End: Ms;
  sources: T20Source[];
  accounts: Array<{ account: string; ok: boolean; status: AccountStatus; error: string | null; cursor: boolean }>;
  unavailableAccounts: Array<{ account: string; status: AccountStatus; error: string | null }>;
  marks: { total: number; found: number;
    notFound: Array<{ account: string; gmailId: string; corpus: string; internalDate: Ms; accountUnavailable: boolean }> };
  // Messages inside the T20 period that are not among the marks: gaps or late delivery.
  t20WindowExtra: Array<{ account: string; gmailId: string; internalDate: Ms; state: string; ingestVia: string }>;
  pendingByDay: Record<string, number>;   // Europe/Prague calendar day → pending messages
  counts: Record<string, number>;         // messages by state
  proposedBoundary: { boundary: Ms; boundaryIso: string; autoConfirmed: false };
  estimates: BoundaryEstimate[];
  editorInputTokenLimit: number;
  jev: { dataProcessingTerms: 'nedoloženy' };
}

const utf8 = (s: string | null): number => (s ? Buffer.byteLength(s, 'utf8') : 0);

// Candidate boundaries: the end of T20 and every Prague 07:00 slot after it up to `now`.
function candidateBoundaries(t20End: Ms, now: Ms): Array<{ at: Ms; label: string }> {
  const out = [{ at: t20End, label: 't20_end' }];
  for (let day = dayKey(t20End); ; day = addDays(day, 1)) {
    const at = slotUtc(day, 7);
    if (at > now) break;
    if (at > t20End) out.push({ at, label: `${day} 07:00` });
  }
  return out;
}

export function buildReport(db: Db, o: {
  now: Ms; activationFrom: Ms; sources: T20Source[]; results: AccountSyncResult[]; editorInputTokenLimit: number;
}): BootstrapReport {
  const t20End = Math.max(o.activationFrom, ...o.sources.map((s) => s.cutoff));
  const cursors = new Map(
    db.all<{ account: string; history_id: string | null }>('SELECT account, history_id FROM accounts')
      .map((r) => [r.account, r.history_id !== null]),
  );
  const accounts = o.results.map((r) => ({
    account: r.account, ok: r.ok, status: r.status, error: r.error, cursor: cursors.get(r.account) ?? false,
  }));
  const unavailable = new Set(o.results.filter((r) => !r.ok).map((r) => r.account));

  const marks = db.all<{ account: string; gmail_id: string; corpus: string; internal_date: number; found: number }>(
    `SELECT b.account, b.gmail_id, b.corpus, b.internal_date,
            EXISTS (SELECT 1 FROM messages m WHERE m.account = b.account AND m.gmail_id = b.gmail_id) AS found
     FROM bootstrap_marks b ORDER BY b.internal_date, b.account, b.gmail_id`,
  );

  const extra = db.all<{ account: string; gmail_id: string; internal_date: number; state: string; ingest_via: string }>(
    `SELECT m.account, m.gmail_id, m.internal_date, m.state, m.ingest_via FROM messages m
     WHERE m.internal_date >= ? AND m.internal_date < ?
       AND NOT EXISTS (SELECT 1 FROM bootstrap_marks b WHERE b.account = m.account AND b.gmail_id = m.gmail_id)
     ORDER BY m.internal_date, m.account, m.gmail_id`,
    o.activationFrom, t20End,
  );

  const pending = db.all<{ internal_date: number; bytes: number; ok: number }>(
    `SELECT m.internal_date,
            coalesce(length(CAST(c.from_hdr AS BLOB)), 0) + coalesce(length(CAST(c.subject AS BLOB)), 0)
              + coalesce(length(CAST(c.body AS BLOB)), 0) AS bytes,
            (c.status = 'ok') AS ok
     FROM messages m LEFT JOIN message_content c ON c.seq = m.seq WHERE m.state = 'pending'`,
  );
  const pendingByDay: Record<string, number> = {};
  for (const p of pending) {
    const d = dayKey(p.internal_date);
    pendingByDay[d] = (pendingByDay[d] ?? 0) + 1;
  }

  const counts: Record<string, number> = { pending: 0, processed: 0, processed_t20: 0, historical: 0 };
  for (const r of db.all<{ state: string; n: number }>('SELECT state, count(*) AS n FROM messages GROUP BY state')) {
    counts[r.state] = r.n;
  }

  const estimates = candidateBoundaries(t20End, o.now).map(({ at, label }): BoundaryEstimate => {
    const delta = pending.filter((p) => p.internal_date >= at);
    const inputBytes = delta.reduce((s, p) => s + p.bytes + MESSAGE_OVERHEAD_BYTES, 0);
    const estTokens = Math.ceil(inputBytes / 2);
    const warnings: BoundaryEstimate['warnings'] = [];
    if (delta.length > T20_SAFE_MESSAGES) warnings.push('timeout_risk');
    if (estTokens > o.editorInputTokenLimit) warnings.push('context_limit');
    return {
      boundary: at, boundaryIso: new Date(at).toISOString(), label,
      deltaMessages: delta.length, becomeHistorical: pending.length - delta.length,
      contentUnavailable: delta.filter((p) => !p.ok).length, inputBytes, estTokens, warnings,
    };
  });

  return {
    version: REPORT_VERSION,
    generatedAt: o.now,
    activationFrom: o.activationFrom,
    t20End,
    sources: o.sources,
    accounts,
    unavailableAccounts: o.results.filter((r) => !r.ok).map((r) => ({ account: r.account, status: r.status, error: r.error })),
    marks: {
      total: marks.length,
      found: marks.filter((m) => m.found).length,
      notFound: marks.filter((m) => !m.found).map((m) => ({
        account: m.account, gmailId: m.gmail_id, corpus: m.corpus, internalDate: m.internal_date,
        accountUnavailable: unavailable.has(m.account),
      })),
    },
    t20WindowExtra: extra.map((m) => ({
      account: m.account, gmailId: m.gmail_id, internalDate: m.internal_date, state: m.state, ingestVia: m.ingest_via,
    })),
    pendingByDay,
    counts,
    proposedBoundary: { boundary: t20End, boundaryIso: new Date(t20End).toISOString(), autoConfirmed: false },
    estimates,
    editorInputTokenLimit: o.editorInputTokenLimit,
    jev: { dataProcessingTerms: 'nedoloženy' },
  };
}
