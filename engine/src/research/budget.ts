import { dayKey } from '../prague.ts';
import type { Clock, Db, Micro, ResearchBudgetDto } from '../types.ts';

// The separate daily research budget (zadání §7): independent of the editor's budget_ledger and BUDGET_CAP_USD, so its
// exhaustion never stops sync, Jev or the editor. Same accounting as budget.ts:
//
//   committed(D) = Σ actual (settled, day D) + Σ reserved (unknown, day D) + Σ reserved (open, ANY day)
//
// A request reserves min(RESEARCH_MAX_REQUEST_USD, what is left today) when it actually starts (not when it is queued) and
// passes exactly that as --max-budget-usd. While open reservations of running requests block the rest of the day, the
// next request waits in the queue; it is refused only when the day is really spent (spentLeft below the minimum).
// Settled with the incremental cost of the request (a follow-up never counts the session's earlier cost). Without a
// reported cost (cancelled or crashed process) the reservation stays counted ('unknown'). Amounts are the API list-price
// equivalent reported by Claude Code; under the OAuth subscription nothing is billed per token.

// Below this a request would most likely stop on its own budget before writing a result (experiment: 0.29–0.64 USD).
export const MIN_REQUEST_MICRO = 500_000;

export type ResearchReservation = { ok: true; id: number; day: string; amount: Micro } | { ok: false; committed: Micro; cap: Micro };

export interface ResearchBudget {
  reserve(): ResearchReservation;
  settle(id: number, actual: Micro | null): void;           // null → unknown (stays counted in its day)
  committed(day: string): Micro;
  spentLeft(): Micro;                                        // cap − (settled + unknown today), open reservations ignored
  minRequest: Micro;
  today(): ResearchBudgetDto;
}

export function createResearchBudget(o: { db: Db; clock: Clock; bootId: string; capMicro: Micro; maxRequestMicro: Micro }): ResearchBudget {
  const { db, clock } = o;
  const minRequest = Math.min(MIN_REQUEST_MICRO, o.maxRequestMicro);

  function committed(day: string): Micro {
    return db.get<{ total: number | null }>(
      `SELECT
         coalesce((SELECT sum(actual_micro) FROM research_ledger WHERE status = 'settled' AND day = ?1), 0)
       + coalesce((SELECT sum(reserved_micro) FROM research_ledger WHERE status = 'unknown' AND day = ?1), 0)
       + coalesce((SELECT sum(reserved_micro) FROM research_ledger WHERE status = 'open'), 0) AS total`, day)?.total ?? 0;
  }

  return {
    committed,
    minRequest,

    spentLeft() {
      const day = dayKey(clock.now());
      const spent = db.get<{ total: number | null }>(
        `SELECT coalesce((SELECT sum(actual_micro) FROM research_ledger WHERE status = 'settled' AND day = ?1), 0)
              + coalesce((SELECT sum(reserved_micro) FROM research_ledger WHERE status = 'unknown' AND day = ?1), 0) AS total`, day)?.total ?? 0;
      return o.capMicro - spent;
    },

    reserve() {
      return db.tx(() => {
        const now = clock.now();
        const day = dayKey(now);
        const c = committed(day);
        const amount = Math.min(o.maxRequestMicro, o.capMicro - c);
        if (amount < minRequest) return { ok: false as const, committed: c, cap: o.capMicro };
        const { lastInsertRowid } = db.run(
          "INSERT INTO research_ledger (day, reserved_micro, status, boot_id, created_at) VALUES (?, ?, 'open', ?, ?)",
          day, amount, o.bootId, now);
        return { ok: true as const, id: lastInsertRowid, day, amount };
      });
    },

    settle(id, actual) {
      const now = clock.now();
      if (actual === null) {
        db.run("UPDATE research_ledger SET status = 'unknown', settled_at = ? WHERE id = ? AND status = 'open'", now, id);
      } else {
        db.run("UPDATE research_ledger SET status = 'settled', actual_micro = ?, settled_at = ? WHERE id = ? AND status = 'open'",
          Math.max(0, Math.ceil(actual)), now, id);
      }
    },

    today() {
      const day = dayKey(clock.now());
      return { day, committedUsd: committed(day) / 1_000_000, capUsd: o.capMicro / 1_000_000,
        maxRequestUsd: o.maxRequestMicro / 1_000_000, basis: 'api_list_price_equivalent' };
    },
  };
}
