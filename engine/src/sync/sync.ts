import { isInboundCandidate } from '../../../src/cache.js';
import { messageFields, TEXT_EXTRACTION_VERSION } from '../../../src/message.js';
import { mapLimit, techError } from '../../../src/util.js';
import { getMeta, setMeta } from '../db.ts';
import { GmailError, isGmailError, isInvalidGrant } from '../gmail/port.ts';
import { detectUnsubscribe, recordUnsubscribe, type UnsubscribeRecord } from '../edition/unsubscribe.ts';
import type {
  AccountStatus, AccountSyncResult, Clock, ContentStatus, Db, GmailMeta, GmailPort, MessageState, Ms, SyncService, Worker,
} from '../types.ts';

// Per-account Gmail synchronisation (architecture §7): incremental history sync with a persistent
// cursor, rescan from the fixed activation_from, content retries. Messages, their content and the
// cursor are written in ONE transaction, so the cursor never moves past data that is not stored.
// Nothing here logs or returns message text; errors are technical (techError / GmailError).

export const MAX_CONTENT_ATTEMPTS = 5;
// Minimum time between two content attempts of one message (schema v4). Paced by time, not by poller passes, so the
// 5 attempts span >= 20 min of a Gmail outage even with a 30 s poller; NULL last_attempt_at (pre-v4 row) = due now.
export const CONTENT_RETRY_INTERVAL_MS = 5 * 60_000;
export const GMAIL_CONCURRENCY = 5;      // per account; the request rate itself is paced in src/gmail.js
const OPEN_WINDOW = { from: 0, cutoff: Infinity };
const MAX_ERROR_LEN = 300;

// Reasons reported when no Gmail call was made.
export const SYNC_BOOTSTRAP_MISSING = 'bootstrap_not_imported';
export const SYNC_BOOTSTRAP_NOT_SCANNED = 'bootstrap_not_scanned';
export const SYNC_TIMEOUT = 'sync_timeout';
// gmail.accounts() failed: every known account (or this placeholder when none is known) is reported unsynced.
export const SYNC_ACCOUNTS_UNAVAILABLE = 'accounts_unavailable';
// After a rescan, the next incremental sync re-lists mail received from RELIST_OVERLAP_MS before the rescan start
// (Gmail search lags behind history; review O2). The pending re-list is kept in meta under RELIST_KEY + account.
export const RELIST_OVERLAP_MS = 15 * 60_000;
const RELIST_KEY = 'sync_relist:';

export interface SyncDeps {
  db: Db;
  gmail: GmailPort;
  clock: Clock;
  concurrency?: number;
  linkKey?: Buffer;                       // V0.2 "Odhlášení newsletteru": HMAC key of link targets (link-hmac.key)
}

export interface EngineSyncService extends SyncService {
  // One account; `rescan` forces a full rescan (activation scan). Never throws.
  syncAccount(account: string, o?: { rescan?: boolean }): Promise<AccountSyncResult>;
}

interface AccountRow { account: string; history_id: string | null; status: AccountStatus }
interface Fetched {
  id: string; internalDate: Ms; status: ContentStatus; from: string | null; subject: string; body: string | null;
  error: string | null;
  unsubscribe?: UnsubscribeRecord;        // V0.2 "Odhlášení newsletteru": HMAC of the detected link only
}

const subjectOf = (meta: GmailMeta): string =>
  (meta.payload?.headers ?? []).find((h) => h.name.toLowerCase() === 'subject')?.value ?? '';

// Technical, content-free error text. Errors built by this module, the port and collectAccount
// already carry techError() output; anything else (raw Gaxios) is reduced here.
export function errorText(e: unknown): string {
  const raw = e instanceof GmailError ? e.message
    : e instanceof Error && !(e as { response?: unknown }).response ? e.message
      : techError(e);
  return String(raw).slice(0, MAX_ERROR_LEN);
}

export function createSyncService(deps: SyncDeps): EngineSyncService {
  const { db, gmail, clock } = deps;
  const unsub = (full: unknown): UnsubscribeRecord | undefined => (deps.linkKey ? detectUnsubscribe(deps.linkKey, full) : undefined);
  const concurrency = deps.concurrency ?? GMAIL_CONCURRENCY;
  const locks = new Map<string, Promise<unknown>>();

  // At most one sync per account at a time: later calls queue behind the running one.
  function exclusive<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(account) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    locks.set(account, next);
    const clear = () => {
      if (locks.get(account) === next) locks.delete(account);
    };
    next.then(clear, clear);
    return next;
  }

  // Connected accounts; null when the list itself is unavailable (review O6: never "zero accounts").
  function accounts(): string[] | null {
    try {
      return [...new Set(gmail.accounts())].sort();
    } catch {
      return null;
    }
  }

  // Failure results for every account known in the DB, so a build reports the sync as failed/incomplete.
  function accountsUnavailable(): AccountSyncResult[] {
    const list = db.all<{ account: string }>('SELECT account FROM accounts ORDER BY account').map((r) => r.account);
    return (list.length ? list : [SYNC_ACCOUNTS_UNAVAILABLE]).map((account) => ({
      account, ok: false, mode: 'incremental' as const, inserted: 0, status: 'error' as const, error: SYNC_ACCOUNTS_UNAVAILABLE,
    }));
  }

  function ensureAccount(account: string): AccountRow {
    db.run('INSERT INTO accounts (account) VALUES (?) ON CONFLICT (account) DO NOTHING', account);
    return db.get<AccountRow>('SELECT account, history_id, status FROM accounts WHERE account = ?', account)!;
  }

  function bootstrapGate(): { status: string; activationFrom: Ms; boundary: Ms | null } | null {
    const row = db.get<{ status: string; activation_from: number; boundary: number | null }>(
      'SELECT status, activation_from, boundary FROM bootstrap WHERE id = 1');
    return row ? { status: row.status, activationFrom: row.activation_from, boundary: row.boundary } : null;
  }

  const known = (account: string, id: string): boolean =>
    db.get('SELECT 1 AS x FROM messages WHERE account = ? AND gmail_id = ?', account, id) !== undefined;

  // historicalBefore = activation_from, or max(activation_from, boundary) for the first sync of an account connected
  // after the bootstrap was resolved (review O3): its older mail was never part of a delta the user approved.
  function stateFor(account: string, id: string, internalDate: Ms, historicalBefore: Ms): MessageState {
    if (db.get('SELECT 1 AS x FROM bootstrap_marks WHERE account = ? AND gmail_id = ?', account, id)) return 'processed_t20';
    if (internalDate < historicalBefore) return 'historical';
    // Everything else is delta, also a late-synced message with an old internalDate (§3.2, §7 point 5).
    return 'pending';
  }

  // getFull + text extraction. null = deleted meanwhile (skip the message). A failure other than
  // 404 keeps the message with content 'retrying'; an invalid grant fails the whole account sync.
  async function fetchContent(account: string, meta: GmailMeta): Promise<Fetched | null> {
    const base = { id: meta.id, internalDate: Number(meta.internalDate) };
    try {
      const full = await gmail.getFull(account, meta.id);
      if (full === null) return null;
      const f = messageFields(full);
      return { ...base, status: 'ok', from: f.from ?? '', subject: f.subject ?? '', body: f.body ?? '', error: null,
        unsubscribe: unsub(full) };
    } catch (e) {
      if (isInvalidGrant(e)) throw e;
      return { ...base, status: 'retrying', from: null, subject: subjectOf(meta), body: null, error: errorText(e) };
    }
  }

  function commit(account: string, fetched: Array<Fetched | null>, cursor: string, via: 'history' | 'rescan',
    historicalBefore: Ms, after?: () => void): number {
    const rows = fetched.filter((f): f is Fetched => f !== null)
      .sort((a, b) => a.internalDate - b.internalDate || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return db.tx(() => {
      const now = clock.now();
      let inserted = 0;
      for (const f of rows) {
        const r = db.run(
          `INSERT INTO messages (account, gmail_id, internal_date, ingested_at, ingest_via, state, state_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account, gmail_id) DO NOTHING`,
          account, f.id, f.internalDate, now, via, stateFor(account, f.id, f.internalDate, historicalBefore), now,
        );
        if (r.changes === 0) continue;
        db.run(
          `INSERT INTO message_content (seq, status, from_hdr, subject, body, text_extraction_version, error, attempts, fetched_at,
             last_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.lastInsertRowid, f.status, f.from, f.subject, f.body,
          f.status === 'ok' ? TEXT_EXTRACTION_VERSION : null, f.error, 1, f.status === 'ok' ? now : null, now,
        );
        if (f.unsubscribe) recordUnsubscribe(db, r.lastInsertRowid, f.unsubscribe, now);
        inserted++;
      }
      db.run(
        `UPDATE accounts SET history_id = ?, cursor_set_at = ?, status = 'ok', error = NULL, last_attempt_at = ?,
           last_ok_at = ?, last_rescan_at = CASE WHEN ? THEN ? ELSE last_rescan_at END WHERE account = ?`,
        cursor, now, now, now, via === 'rescan' ? 1 : 0, now, account,
      );
      after?.();
      return inserted;
    });
  }

  // Inbound candidates of one account received at or after `from`, WITHOUT an upper bound (review O2: a cutoff at the
  // local clock loses mail stamped ahead of it, which the history from H0 never reports either). Same selection rule
  // as collectAccount (src/cache.js); only unknown ids, each once.
  async function listSince(account: string, from: Ms): Promise<GmailMeta[]> {
    const q = `-in:sent -in:drafts after:${Math.floor(from / 1000) - 1}`;
    const seen = new Set<string>();
    const out: GmailMeta[] = [];
    let pageToken: string | undefined;
    do {
      const page = await gmail.listIds(account, q, pageToken);
      const ids = page.ids.filter((id) => !seen.has(id) && !known(account, id));
      for (const id of ids) seen.add(id);
      // Any getMetadata failure (other than 404 → null) rejects: no transaction, nothing stored.
      const metas: Array<GmailMeta | null> = await mapLimit(ids, concurrency, (id: string) => gmail.getMetadata(account, id));
      for (const m of metas) if (m && isInboundCandidate(m, { from, cutoff: Infinity })) out.push(m);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  async function incremental(account: string, start: string, historicalBefore: Ms): Promise<number> {
    const ids = new Set<string>();
    // Cursor = historyId of the FIRST page (review O4): a later page may report a newer historyId whose changes the
    // earlier pages did not contain. Reading a change twice is harmless (known ids are skipped).
    let cursor: string | null = null;
    let pageToken: string | undefined;
    do {
      const page = await gmail.listHistory(account, start, pageToken);
      for (const id of page.ids) ids.add(id);
      cursor ??= page.historyId;
      pageToken = page.nextPageToken;
    } while (pageToken);

    const unknown = [...ids].filter((id) => !known(account, id));
    // Any getMetadata failure (other than 404 → null) rejects here: no transaction, cursor stays.
    const metas: Array<GmailMeta | null> = await mapLimit(unknown, concurrency, (id: string) => gmail.getMetadata(account, id));
    const candidates = metas.filter((m): m is GmailMeta => m !== null && isInboundCandidate(m, OPEN_WINDOW));
    // First incremental sync after a rescan: also re-list the trailing window before the rescan start (review O2).
    const relistKey = `${RELIST_KEY}${account}`;
    const relistFrom = getMeta<number>(db, relistKey);
    if (typeof relistFrom === 'number') {
      const have = new Set(candidates.map((m) => m.id));
      for (const m of await listSince(account, relistFrom - RELIST_OVERLAP_MS)) if (!have.has(m.id)) candidates.push(m);
    }
    const fetched: Array<Fetched | null> = await mapLimit(candidates, concurrency, (m: GmailMeta) => fetchContent(account, m));
    return commit(account, fetched, cursor ?? start, 'history', historicalBefore,
      relistFrom === undefined ? undefined : () => { db.run('DELETE FROM meta WHERE key = ?', relistKey); });
  }

  // Full listing from the fixed lower bound activation_from, no upper bound. H0 is read BEFORE listing, so mail
  // delivered meanwhile is listed now or arrives incrementally from H0; the overlap is removed by UNIQUE / known().
  async function rescan(account: string, activationFrom: Ms, historicalBefore: Ms): Promise<number> {
    const startedAt = clock.now();
    const h0 = (await gmail.getProfile(account)).historyId;
    const found = await listSince(account, activationFrom);
    const fetched: Array<Fetched | null> = await mapLimit(found, concurrency, (m: GmailMeta) => fetchContent(account, m));
    return commit(account, fetched, h0, 'rescan', historicalBefore, () => setMeta(db, `${RELIST_KEY}${account}`, startedAt));
  }

  function fail(account: string, mode: AccountSyncResult['mode'], e: unknown): AccountSyncResult {
    const status: AccountStatus = isInvalidGrant(e) ? 'needs_reauth' : 'error';
    const error = errorText(e);
    // The cursor (history_id) is never touched on failure.
    db.run('UPDATE accounts SET status = ?, error = ?, last_attempt_at = ? WHERE account = ?', status, error, clock.now(), account);
    return { account, ok: false, mode, inserted: 0, status, error };
  }

  async function run(account: string, forceRescan: boolean): Promise<AccountSyncResult> {
    let mode: AccountSyncResult['mode'] = 'incremental';
    try {
      const row = ensureAccount(account);
      const gate = bootstrapGate();
      if (!gate) return { account, ok: false, mode, inserted: 0, status: row.status, error: SYNC_BOOTSTRAP_MISSING };
      // Before the activation scan nothing is synced automatically (the scan is an explicit user step).
      if (!forceRescan && gate.status === 'imported') {
        return { account, ok: false, mode, inserted: 0, status: row.status, error: SYNC_BOOTSTRAP_NOT_SCANNED };
      }
      // An account never synced before and first seen after the resolution: its mail older than the boundary is
      // historical (review O3). Accounts present at resolution keep activation_from: their late-synced mail stays
      // delta (§7 point 5). An oversized delta is handled explicitly by the operator (cli historicalize).
      const firstAfterResolution = row.history_id === null && gate.status === 'resolved' && gate.boundary !== null;
      const historicalBefore = firstAfterResolution ? Math.max(gate.activationFrom, gate.boundary!) : gate.activationFrom;
      let inserted: number;
      if (forceRescan || row.history_id === null) {
        mode = 'rescan';
        inserted = await rescan(account, gate.activationFrom, historicalBefore);
      } else {
        try {
          inserted = await incremental(account, row.history_id, historicalBefore);
        } catch (e) {
          if (!isGmailError(e, 'cursor_expired')) throw e;
          mode = 'rescan';
          inserted = await rescan(account, gate.activationFrom, historicalBefore);
        }
      }
      return { account, ok: true, mode, inserted, status: 'ok', error: null };
    } catch (e) {
      try {
        return fail(account, mode, e);
      } catch {
        return { account, ok: false, mode, inserted: 0, status: 'error', error: errorText(e) };
      }
    }
  }

  function syncAccount(account: string, o: { rescan?: boolean } = {}): Promise<AccountSyncResult> {
    return exclusive(account, () => run(account, o.rescan === true));
  }

  // Waits for the account sync at most until deadlineAt; the sync itself continues in the background
  // and, being transactional, either commits completely later or not at all.
  function withDeadline(account: string, p: Promise<AccountSyncResult>, deadlineAt?: Ms): Promise<AccountSyncResult> {
    if (deadlineAt === undefined) return p;
    return new Promise((resolve) => {
      const timer = clock.setTimeout(() => {
        const row = db.get<{ status: AccountStatus }>('SELECT status FROM accounts WHERE account = ?', account);
        resolve({ account, ok: false, mode: 'incremental', inserted: 0, status: row?.status ?? 'unknown', error: SYNC_TIMEOUT });
      }, Math.max(0, deadlineAt - clock.now()));
      p.then((r) => {
        clock.clearTimeout(timer);
        resolve(r);
      });
    });
  }

  return {
    syncAccount,

    async syncAll(o = {}) {
      const list = accounts();
      if (list === null) return accountsUnavailable();
      return Promise.all(list.map((a) => withDeadline(a, syncAccount(a), o.deadlineAt)));
    },

    async rescanAll() {
      const list = accounts();
      if (list === null) return accountsUnavailable();
      return Promise.all(list.map((a) => syncAccount(a, { rescan: true })));
    },

    // Re-fetches content of 'retrying' messages whose last attempt is at least CONTENT_RETRY_INTERVAL_MS old; after
    // MAX_CONTENT_ATTEMPTS attempts → 'failed' (the message then enters a snapshot with a marker). Returns how many became 'ok'.
    async retryContent() {
      const due = clock.now() - CONTENT_RETRY_INTERVAL_MS;
      const rows = db.all<{ seq: number; account: string; gmail_id: string; attempts: number }>(
        `SELECT c.seq, m.account, m.gmail_id, c.attempts FROM message_content c JOIN messages m ON m.seq = c.seq
         JOIN accounts a ON a.account = m.account
         WHERE c.status = 'retrying' AND a.status != 'needs_reauth' AND (c.last_attempt_at IS NULL OR c.last_attempt_at <= ?)
         ORDER BY m.internal_date DESC, c.seq`, due,
      );
      let ok = 0;
      await mapLimit(rows, concurrency, async (r: { seq: number; account: string; gmail_id: string; attempts: number }) => {
        const attempts = r.attempts + 1;
        try {
          const full = await gmail.getFull(r.account, r.gmail_id);
          if (full === null) {
            db.run(`UPDATE message_content SET status = 'failed', error = 'not_found', attempts = ?, last_attempt_at = ?
                      WHERE seq = ? AND status = 'retrying'`, attempts, clock.now(), r.seq);
            return;
          }
          const f = messageFields(full);
          const res = db.run(
            `UPDATE message_content SET status = 'ok', from_hdr = ?, subject = ?, body = ?, text_extraction_version = ?,
               error = NULL, attempts = ?, fetched_at = ?, last_attempt_at = ? WHERE seq = ? AND status = 'retrying'`,
            f.from ?? '', f.subject ?? '', f.body ?? '', TEXT_EXTRACTION_VERSION, attempts, clock.now(), clock.now(), r.seq,
          );
          ok += res.changes;
          const u = res.changes ? unsub(full) : undefined;
          if (u) recordUnsubscribe(db, r.seq, u, clock.now());
        } catch (e) {
          if (isInvalidGrant(e)) return; // not the message's fault: no attempt is consumed
          db.run('UPDATE message_content SET status = ?, error = ?, attempts = ?, last_attempt_at = ? WHERE seq = ? AND status = \'retrying\'',
            attempts >= MAX_CONTENT_ATTEMPTS ? 'failed' : 'retrying', errorText(e), attempts, clock.now(), r.seq);
        }
      });
      return ok;
    },
  };
}

// Background poller (§7): every SYNC_INTERVAL_S a sync of all accounts followed by content retries.
// Ticks never overlap; kick() runs one as soon as possible.
// runNow(): the same pass as the timer (sync all accounts, retry content) on request, e.g. the "Synchronizovat teď" button.
// A pass already running is joined, never doubled; the next timer pass is counted from the end of this one.
export interface SyncPoller extends Worker { runNow(): Promise<void> }

export function createSyncPoller(o: { sync: SyncService; clock: Clock; intervalS: number; onError?: (e: unknown) => void }): SyncPoller {
  let timer: unknown = null;
  let running: Promise<void> | null = null;
  let stopped = true;

  const tick = (): Promise<void> => {
    if (running) return running;
    running = (async () => {
      try {
        await o.sync.syncAll();
        await o.sync.retryContent();
      } catch (e) {
        o.onError?.(e);
      }
    })().finally(() => {
      running = null;
      schedule();
    });
    return running;
  };

  function schedule(): void {
    if (stopped) return;
    if (timer !== null) o.clock.clearTimeout(timer);
    timer = o.clock.setTimeout(() => {
      timer = null;
      void tick();
    }, o.intervalS * 1000);
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer !== null) o.clock.clearTimeout(timer);
      timer = null;
      if (running) await running;
    },
    kick() {
      if (!stopped) void tick();
    },
    runNow() {
      return stopped ? Promise.resolve() : tick();
    },
  };
}
