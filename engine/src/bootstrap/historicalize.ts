import { EngineError, isEngineError } from '../errors.ts';
import type { ArtifactRef, Clock, Db, Ms } from '../types.ts';

// Explicit operator step (review O3, spec §9): when the delta exceeds what one editor call can take, the editor input
// is never truncated or split; the build reports it and the USER decides. This moves pending messages received before
// `before` to historical (they will never be edited) and writes a report artifact with counts only (no text, no ids).
// Only after the bootstrap is resolved and never while a build is active (a running snapshot keeps its messages).

export interface HistoricalizeDeps {
  db: Db;
  clock: Clock;
  artifacts: { writeJson(rel: string, value: unknown): ArtifactRef };
}

export interface HistoricalizeResult {
  confirmed: boolean;
  before: Ms;
  beforeIso: string;
  moved: number;                          // with confirm=false: how many WOULD move
  byAccount: Record<string, number>;
  reportPath: string | null;
  reportSha256: string | null;
}

const bad = (msg: string) => new EngineError('bad_request', msg);
const stamp = (ms: Ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace('.', '');

function countsByState(db: Db): Record<string, number> {
  const counts: Record<string, number> = { pending: 0, processed: 0, processed_t20: 0, historical: 0 };
  for (const c of db.all<{ state: string; n: number }>('SELECT state, count(*) AS n FROM messages GROUP BY state')) counts[c.state] = c.n;
  return counts;
}

export function historicalizePending(deps: HistoricalizeDeps, before: Ms, o: { confirm: boolean }): HistoricalizeResult {
  const { db, clock, artifacts } = deps;
  if (typeof before !== 'number' || !Number.isFinite(before)) throw bad('invalid time');
  return db.tx(() => {
    const now = clock.now();
    const boot = db.get<{ status: string }>('SELECT status FROM bootstrap WHERE id = 1');
    if (boot?.status !== 'resolved') throw bad('bootstrap not resolved (use the boundary instead)');
    if (before > now) throw bad('time in the future');
    if (db.get("SELECT 1 AS x FROM builds WHERE status = 'building'")) throw new EngineError('busy', 'a build is running');

    const byAccount: Record<string, number> = {};
    for (const r of db.all<{ account: string; n: number }>(
      `SELECT account, count(*) AS n FROM messages WHERE state = 'pending' AND internal_date < ? GROUP BY account ORDER BY account`,
      before,
    )) byAccount[r.account] = r.n;
    const total = Object.values(byAccount).reduce((s, n) => s + n, 0);
    const base = { before, beforeIso: new Date(before).toISOString(), byAccount };
    if (!o.confirm) return { confirmed: false, ...base, moved: total, reportPath: null, reportSha256: null };

    const countsBefore = countsByState(db);
    const moved = db.run(
      `UPDATE messages SET state = 'historical', state_at = ? WHERE state = 'pending' AND internal_date < ?`, now, before,
    ).changes;
    const report = {
      version: 1, kind: 'historicalize', at: now, atIso: new Date(now).toISOString(), ...base, moved,
      countsBefore, countsAfter: countsByState(db),
    };
    let ref: ArtifactRef | null = null;
    for (let n = 0; !ref; n++) {
      try {
        ref = artifacts.writeJson(`bootstrap/historicalize-${stamp(now)}${n ? `-${n}` : ''}.json`, report);
      } catch (e) {
        if (!isEngineError(e, 'conflict') || n >= 20) throw e;   // the transaction rolls back: nothing moved
      }
    }
    return { confirmed: true, ...base, moved, reportPath: ref.path, reportSha256: ref.sha256 };
  });
}
