import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../artifacts.ts';
import { EngineError, isEngineError } from '../errors.ts';
import { buildReport, type T20Source } from './report.ts';
import type { ArtifactRef, BootstrapDto, BootstrapService, Clock, Db, MessageState, Ms, SyncService } from '../types.ts';

// Bootstrap (architecture §7, user decision 1): import the exact T20 identities as processed,
// explicit activation scan (rescan of all accounts + cursors + report), then the user sets the
// boundary of historical mail. Nothing is ever confirmed automatically.

// SHA-256 of the authoritative T20 corpora (bootstrap inventory B.1).
export const T20_EXPECTED: Readonly<Record<string, string>> = Object.freeze({
  K3: 'd8c9e6b7a9b37aff7cc4e86eca649f2231ee44499875367f34cd9a30df490890',
  K4: '4e493cb71f34494f9a861eff689fdb63387bd9e102da65c1623bb93c037a8445',
  K5: '867d357a021245d96bc03b41fa725aa4eb2b21bbce0c8e90ec8eb673de373a42',
});

export interface BootstrapDeps {
  db: Db;
  sync: Pick<SyncService, 'rescanAll'>;
  clock: Clock;
  artifacts: { writeJson(rel: string, value: unknown): ArtifactRef; absPath(rel: string): string };
  accounts: () => string[];               // connected accounts (GmailPort.accounts)
  editorInputTokenLimit?: number;
}

interface BootstrapRow {
  status: 'imported' | 'scanned' | 'resolved'; activation_from: number; t20_sources_json: string;
  scanned_at: number | null; report_path: string | null; report_sha256: string | null;
  boundary: number | null; boundary_counts_json: string | null; resolved_at: number | null;
}

interface Mark { account: string; gmailId: string; internalDate: Ms; corpus: string }

const bad = (msg: string) => new EngineError('bad_request', msg);

function parseTime(v: unknown, what: string): Ms {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw bad(`T20 ${what}: invalid time`);
  return ms;
}

const stamp = (ms: Ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace('.', ''); // 20261126T080000000Z

// Reads and checks one corpus.json; throws EngineError bad_request on any mismatch.
function readCorpus(dir: string, corpus: string, expectedSha: string): { source: T20Source; marks: Mark[] } {
  if (!/^[A-Za-z0-9_-]+$/.test(corpus)) throw bad(`T20 ${corpus}: invalid corpus name`);
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(dir, corpus, 'corpus.json'));
  } catch {
    throw bad(`T20 ${corpus}: corpus.json not readable`);
  }
  const hash = sha256(bytes);
  if (hash !== expectedSha) throw bad(`T20 ${corpus}: sha256 mismatch`);
  let doc: {
    corpus?: unknown; ok?: unknown; boundary?: { from?: unknown; cutoff?: unknown }; meta?: { from?: unknown; cutoff?: unknown };
    messages?: unknown;
  };
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw bad(`T20 ${corpus}: invalid JSON`);
  }
  if (doc.corpus !== undefined && doc.corpus !== corpus) throw bad(`T20 ${corpus}: corpus name differs`);
  if (doc.ok === false) throw bad(`T20 ${corpus}: corpus is not ok`);
  const win = doc.boundary ?? doc.meta ?? {};
  const from = parseTime(win.from, `${corpus} from`);
  const cutoff = parseTime(win.cutoff, `${corpus} cutoff`);
  if (!(from < cutoff)) throw bad(`T20 ${corpus}: empty window`);
  if (!Array.isArray(doc.messages) || doc.messages.length === 0) throw bad(`T20 ${corpus}: no messages`);

  const marks: Mark[] = [];
  const seen = new Set<string>();
  for (const m of doc.messages as Array<Record<string, unknown>>) {
    const { account, id, internalDate } = m ?? {};
    if (typeof account !== 'string' || !account || typeof id !== 'string' || !id || typeof internalDate !== 'number' ||
        !Number.isInteger(internalDate)) {
      throw bad(`T20 ${corpus}: invalid message identity`);
    }
    if (internalDate < from || internalDate >= cutoff) throw bad(`T20 ${corpus}: internalDate outside the corpus window`);
    const key = `${account}\n${id}`;
    if (seen.has(key)) throw bad(`T20 ${corpus}: duplicate identity`);
    seen.add(key);
    marks.push({ account, gmailId: id, internalDate, corpus });
  }
  return { source: { corpus, sha256: hash, count: marks.length, from, cutoff }, marks };
}

export function createBootstrapService(deps: BootstrapDeps): BootstrapService {
  const { db, clock, artifacts } = deps;
  const tokenLimit = deps.editorInputTokenLimit ?? 900_000;
  let reportCache: { sha: string; report: unknown } | null = null;
  let scanning: Promise<BootstrapDto> | null = null;

  const row = () => db.get<BootstrapRow>('SELECT * FROM bootstrap WHERE id = 1');

  function connectedAccounts(): string[] {
    try {
      return deps.accounts();
    } catch {
      return [];
    }
  }

  function readReport(r: BootstrapRow): unknown | null {
    if (!r.report_path || !r.report_sha256) return null;
    if (reportCache?.sha === r.report_sha256) return reportCache.report;
    let bytes: Buffer;
    try {
      bytes = readFileSync(artifacts.absPath(r.report_path));
    } catch {
      throw new EngineError('not_found', 'bootstrap report missing');
    }
    if (sha256(bytes) !== r.report_sha256) throw new EngineError('conflict', 'bootstrap report integrity check failed');
    const report = JSON.parse(bytes.toString('utf8')) as unknown;
    reportCache = { sha: r.report_sha256, report };
    return report;
  }

  function status(): BootstrapDto {
    const r = row();
    const counts: Record<MessageState, number> = { pending: 0, processed: 0, processed_t20: 0, historical: 0 };
    for (const c of db.all<{ state: MessageState; n: number }>('SELECT state, count(*) AS n FROM messages GROUP BY state')) {
      counts[c.state] = c.n;
    }
    const t20Count = db.get<{ n: number }>('SELECT count(*) AS n FROM bootstrap_marks')?.n ?? 0;
    return {
      status: r?.status ?? 'none',
      activationFrom: r?.activation_from ?? null,
      t20Count,
      report: r ? readReport(r) : null,
      reportSha256: r?.report_sha256 ?? null,
      boundary: r?.boundary ?? null,
      counts,
      jevTerms: 'pending',
    };
  }

  // Idempotent: the same corpora (same hashes, windows and counts) give the same state; a different
  // import over an existing one is refused, as is any hash, window or identity mismatch.
  function importT20(dir: string, expected: Record<string, string>): BootstrapDto {
    const names = Object.keys(expected).sort();
    if (names.length === 0) throw bad('T20: no corpora expected');
    const parsed = names.map((c) => readCorpus(dir, c, expected[c]));
    parsed.sort((a, b) => a.source.from - b.source.from);
    for (let i = 1; i < parsed.length; i++) {
      // Contiguous windows: no gap inside the experimental period (inventory B.3).
      if (parsed[i - 1].source.cutoff !== parsed[i].source.from) throw bad('T20: corpus windows are not contiguous');
    }
    const all = new Set<string>();
    for (const p of parsed) {
      for (const m of p.marks) {
        const key = `${m.account}\n${m.gmailId}`;
        if (all.has(key)) throw bad('T20: identity in more than one corpus');
        all.add(key);
      }
    }
    const sources = parsed.map((p) => p.source);
    const sourcesJson = JSON.stringify(sources);
    const activationFrom = sources[0].from;

    db.tx(() => {
      const existing = row();
      if (existing) {
        if (existing.t20_sources_json !== sourcesJson) throw new EngineError('conflict', 'a different T20 import exists');
        return;
      }
      for (const p of parsed) {
        for (const m of p.marks) {
          db.run('INSERT INTO bootstrap_marks (account, gmail_id, internal_date, corpus) VALUES (?, ?, ?, ?)',
            m.account, m.gmailId, m.internalDate, m.corpus);
        }
      }
      db.run(`INSERT INTO bootstrap (id, status, activation_from, t20_sources_json) VALUES (1, 'imported', ?, ?)`,
        activationFrom, sourcesJson);
      // Defensive: identities stored before the import (normally none) become processed too.
      db.run(
        `UPDATE messages SET state = 'processed_t20', state_at = ? WHERE state IN ('pending', 'historical')
           AND EXISTS (SELECT 1 FROM bootstrap_marks b WHERE b.account = messages.account AND b.gmail_id = messages.gmail_id)`,
        clock.now(),
      );
    });
    return status();
  }

  function writeReport(report: unknown, now: Ms): ArtifactRef {
    for (let n = 0; ; n++) {
      try {
        return artifacts.writeJson(`bootstrap/report-${stamp(now)}${n ? `-${n}` : ''}.json`, report);
      } catch (e) {
        if (!isEngineError(e, 'conflict') || n >= 20) throw e;
      }
    }
  }

  async function doScan(): Promise<BootstrapDto> {
    const r = row();
    if (!r) throw bad('T20 import missing');
    if (r.status === 'resolved') throw new EngineError('conflict', 'bootstrap already resolved');
    const results = await deps.sync.rescanAll();
    const now = clock.now();
    const report = buildReport(db, {
      now, activationFrom: r.activation_from, sources: JSON.parse(r.t20_sources_json) as T20Source[], results,
      editorInputTokenLimit: tokenLimit,
    });
    const ref = writeReport(report, now);
    const changed = db.run(
      `UPDATE bootstrap SET status = 'scanned', scanned_at = ?, report_path = ?, report_sha256 = ?
       WHERE id = 1 AND status != 'resolved'`,
      now, ref.path, ref.sha256,
    ).changes;
    if (changed === 0) throw new EngineError('conflict', 'bootstrap already resolved');
    reportCache = { sha: ref.sha256, report: JSON.parse(JSON.stringify(report)) };
    return status();
  }

  return {
    importT20,
    status,

    // Activation scan: only on explicit user request (CLI / POST). Concurrent calls share one scan.
    scan() {
      if (!scanning) {
        scanning = doScan().finally(() => {
          scanning = null;
        });
      }
      return scanning;
    },

    resolve(boundary: Ms, reportSha256: string): BootstrapDto {
      if (typeof boundary !== 'number' || !Number.isFinite(boundary)) throw bad('invalid boundary');
      if (typeof reportSha256 !== 'string' || !reportSha256) throw bad('reportSha256 required');
      db.tx(() => {
        const r = row();
        const now = clock.now();
        if (!r) throw bad('T20 import missing');
        if (r.status === 'resolved') throw new EngineError('conflict', 'bootstrap already resolved');
        if (r.status !== 'scanned' || !r.report_sha256) throw bad('activation scan missing');
        if (reportSha256 !== r.report_sha256) throw new EngineError('stale_report', 'report is not the latest');
        if (boundary < r.activation_from) throw bad('boundary before activation_from');
        if (boundary > now) throw bad('boundary in the future');
        if (db.get("SELECT 1 AS x FROM builds WHERE status = 'building'")) throw new EngineError('busy', 'a build is running');
        for (const account of connectedAccounts()) {
          db.run('INSERT INTO accounts (account) VALUES (?) ON CONFLICT (account) DO NOTHING', account);
        }
        if (db.get('SELECT 1 AS x FROM accounts WHERE history_id IS NULL')) throw bad('an account has no sync cursor');

        // Only mail the approved report covered (ingested up to the scan, review O9). Mail synced after it stays delta
        // even before the boundary (§7 point 5).
        const moved = db.run(
          `UPDATE messages SET state = 'historical', state_at = ? WHERE state = 'pending' AND internal_date < ? AND ingested_at <= ?`,
          now, boundary, r.scanned_at ?? now,
        ).changes;
        const counts: Record<string, number> = { pending: 0, processed: 0, processed_t20: 0, historical: 0 };
        for (const c of db.all<{ state: string; n: number }>('SELECT state, count(*) AS n FROM messages GROUP BY state')) {
          counts[c.state] = c.n;
        }
        db.run(
          `UPDATE bootstrap SET status = 'resolved', boundary = ?, boundary_counts_json = ?, resolved_at = ?
           WHERE id = 1 AND status = 'scanned'`,
          boundary, JSON.stringify({ movedToHistorical: moved, ...counts }), now,
        );
      });
      return status();
    },
  };
}
