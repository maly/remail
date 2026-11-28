import { EngineError } from './errors.ts';
import { dayKey } from './prague.ts';
import type { Budget, BudgetDto, CallKind, Clock, Db, Micro } from './types.ts';

// Daily budget with up-front reservations (architecture §9). The budget day is the Europe/Prague
// calendar day at reservation time; settlement stays in that day.
//
// committed(D) = Σ actual (settled, day D) + Σ reserved (unknown, day D) + Σ reserved (open, ANY day)
//
// Open reservations count everywhere, so a call started before midnight still blocks the next day
// until it settles. `unknown` (no usage, restart, unknown Jev billing) stays counted in its own day only.

export interface BudgetOptions {
  db: Db;
  clock: Clock;
  bootId: string;
  capMicro: Micro;
  targetMicro: Micro;
}

export interface EngineBudget extends Budget {
  committed(day: string): Micro;
}

const KINDS: ReadonlySet<CallKind> = new Set(['editor', 'segmenter', 'jev', 'rerun', 'explain', 'calibrate']);

function toMicro(v: number, what: string): Micro {
  if (!Number.isFinite(v) || v < 0) throw new EngineError('bad_request', `invalid ${what}`);
  return Math.ceil(v);
}

export function createBudget(o: BudgetOptions): EngineBudget {
  const { db, clock } = o;

  function committed(day: string): Micro {
    const row = db.get<{ total: number | null }>(
      `SELECT
         coalesce((SELECT sum(actual_micro) FROM budget_ledger WHERE status = 'settled' AND day = ?1), 0)
       + coalesce((SELECT sum(reserved_micro) FROM budget_ledger WHERE status = 'unknown' AND day = ?1), 0)
       + coalesce((SELECT sum(reserved_micro) FROM budget_ledger WHERE status = 'open'), 0) AS total`,
      day,
    );
    return row?.total ?? 0;
  }

  return {
    committed,

    reserve(kind, estimate) {
      if (!KINDS.has(kind)) throw new EngineError('bad_request', 'invalid call kind');
      const est = toMicro(estimate, 'estimate');
      // BEGIN IMMEDIATE: the check and the insert are atomic even across connections/processes.
      return db.tx(() => {
        const now = clock.now();
        const day = dayKey(now);
        const c = committed(day);
        if (c + est > o.capMicro) return { ok: false as const, committed: c, cap: o.capMicro };
        const { lastInsertRowid } = db.run(
          `INSERT INTO budget_ledger (day, kind, reserved_micro, status, boot_id, created_at)
           VALUES (?, ?, ?, 'open', ?, ?)`,
          day, kind, est, o.bootId, now,
        );
        return { ok: true as const, id: lastInsertRowid, day };
      });
    },

    // actual = null (and source = null) → 'unknown': the reservation stays counted in its day.
    settle(id, actual, source) {
      if ((actual === null) !== (source === null)) {
        throw new EngineError('bad_request', 'actual and source must both be null or both set');
      }
      if (source === 'zero' && actual !== 0) throw new EngineError('bad_request', "source 'zero' requires actual 0");
      const now = clock.now();
      db.tx(() => {
        const r = actual === null
          ? db.run(
            "UPDATE budget_ledger SET status = 'unknown', settled_at = ? WHERE id = ? AND status = 'open'", now, id)
          : db.run(
            `UPDATE budget_ledger
                SET status = 'settled', actual_micro = ?1, cost_source = ?2, settled_at = ?3,
                    overrun = CASE WHEN ?1 > reserved_micro THEN 1 ELSE 0 END
              WHERE id = ?4 AND status = 'open'`,
            toMicro(actual, 'actual'), source, now, id);
        if (r.changes !== 1) throw new EngineError('conflict', 'reservation is not open');
      });
    },

    today(): BudgetDto {
      const day = dayKey(clock.now());
      const c = committed(day);
      const overrun = db.get<{ n: number }>(
        'SELECT count(*) AS n FROM budget_ledger WHERE day = ? AND overrun = 1', day,
      );
      return {
        day,
        committedUsd: c / 1_000_000,
        targetUsd: o.targetMicro / 1_000_000,
        capUsd: o.capMicro / 1_000_000,
        overTarget: c > o.targetMicro,
        overrun: (overrun?.n ?? 0) > 0,
      };
    },
  };
}
