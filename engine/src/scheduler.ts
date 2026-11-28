import { addDays, dayKey, slotUtc } from './prague.ts';
import type { BuildService, Clock, Db, EventBus, Ms, Scheduler } from './types.ts';

// Internal scheduler (architecture §11, spec §5): slots 07:00 ("ranní") and 15:00 ("odpolední") Europe/Prague, computed
// through Intl, so DST changes are handled (both times lie outside the skipped and the repeated hour). A tick every
// 30 s looks at the newest slot ≤ now without a record: within SCHEDULE_CATCHUP_MIN it triggers a scheduled build
// (the build service records the slot as started / skipped_busy / skipped_bootstrap in the same transaction as the
// lock), otherwise it is recorded as missed. The slot is the primary key, so a restart never repeats it. Ad hoc builds
// never touch slots. The same tick announces editions that just left the visibility window (SSE editions_expired).

export const TICK_MS = 30_000;

// Automatic repeat of a failed build (decision 26. 11. 2026, provider outage). The newest build failed for a reason that
// may pass by itself → a new build of the same kind (and slot label) RETRY_AFTER_MS after the failure, while mail is
// pending and the next regular slot is not too close (the slot build takes over). policy_denied sends and pays nothing,
// so it repeats until the slot; failures after a paid call (editor_error, timeout, interrupted) at most
// RETRY_PAID_LIMIT times in a row. Budget, truncated or invalid output, input too large and integrity errors are not
// repeated (a repeat would not help or would pay again for the same result). An empty build in which no account synced
// is repeated like policy_denied (free).
export const RETRY_AFTER_MS = 15 * 60_000;
export const RETRY_SLOT_MARGIN_MS = 15 * 60_000;
export const RETRY_PAID_LIMIT = 3;
const RETRY_FREE = new Set(['policy_denied']);
const RETRY_PAID = new Set(['editor_error', 'timeout', 'interrupted']);

function unsyncedEmpty(db: Db, buildId: number): boolean {
  const r = db.get<{ n: number; ok: number }>(
    'SELECT count(*) AS n, coalesce(sum(synced), 0) AS ok FROM build_accounts WHERE build_id = ?', buildId);
  return !!r && r.n > 0 && r.ok === 0;
}

export function nextRetry(db: Db): { at: Ms; buildId: number; trigger: 'scheduled' | 'adhoc'; slotUtc: Ms | null } | null {
  const recent = db.all<{ id: number; trigger: 'scheduled' | 'adhoc'; slot_utc: number | null; status: string;
    fail_reason: string | null; started_at: number; finished_at: number | null }>(
    `SELECT id, trigger, slot_utc, status, fail_reason, started_at, finished_at FROM builds ORDER BY id DESC LIMIT ?`,
    RETRY_PAID_LIMIT + 50,
  );
  const last = recent[0];
  if (!last) return null;
  // An empty build in which no account synced did not see the mailbox at all (e.g. no network after waking up): it is
  // repeated like a free failure, nothing was sent to a model (incident 27. 11. 2026).
  const blind = last.status === 'empty' && unsyncedEmpty(db, last.id);
  if (!blind) {
    if (last.status !== 'failed' || !last.fail_reason) return null;
    if (!RETRY_FREE.has(last.fail_reason) && !RETRY_PAID.has(last.fail_reason)) return null;
  }
  let paid = 0;
  for (const b of recent) {
    if (b.status !== 'failed') break;
    if (RETRY_PAID.has(b.fail_reason ?? '')) paid++;
  }
  if (paid > RETRY_PAID_LIMIT) return null;
  const pending = db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE state = 'pending'")?.n ?? 0;
  if (pending === 0) return null;
  const failedAt = last.finished_at ?? last.started_at;
  const at = failedAt + RETRY_AFTER_MS;
  if (at > nextSlotAfter(failedAt).utc - RETRY_SLOT_MARGIN_MS) return null;
  return { at, buildId: last.id, trigger: last.trigger, slotUtc: last.slot_utc };
}
export const SLOTS: ReadonlyArray<{ hour: number; label: string }> = [{ hour: 7, label: 'ranní' }, { hour: 15, label: 'odpolední' }];

export interface SchedulerOptions {
  db: Db;
  clock: Clock;
  builds: Pick<BuildService, 'trigger'>;
  retry?: boolean;                         // automatic repeat of failed builds (default on)
  catchupMin: number;                      // SCHEDULE_CATCHUP_MIN
  events?: EventBus;
  editionTtlH?: number;                    // EDITION_TTL_H, for editions_expired
  onError?(e: unknown): void;
}

function slotsAround(now: Ms): Array<{ utc: Ms; label: string }> {
  const today = dayKey(now);
  const out: Array<{ utc: Ms; label: string }> = [];
  for (const day of [addDays(today, -1), today, addDays(today, 1)]) {
    for (const s of SLOTS) out.push({ utc: slotUtc(day, s.hour), label: s.label });
  }
  return out.sort((a, b) => a.utc - b.utc);
}

export function latestSlot(now: Ms): { utc: Ms; label: string } {
  return slotsAround(now).filter((s) => s.utc <= now).at(-1)!;
}

export function nextSlotAfter(now: Ms): { utc: Ms; label: string } {
  return slotsAround(now).find((s) => s.utc > now)!;
}

export function createScheduler(o: SchedulerOptions): Scheduler {
  const { db, clock } = o;
  let timer: unknown = null;
  let started = false;
  let expiryCheckedAt: Ms | null = null;

  function checkExpiry(now: Ms): void {
    if (!o.events || o.editionTtlH === undefined) return;
    const ttl = o.editionTtlH * 3_600_000;
    if (expiryCheckedAt !== null) {
      const ids = db.all<{ id: number }>(
        `SELECT id FROM builds WHERE status = 'published' AND published_at > ? AND published_at <= ? ORDER BY id`,
        expiryCheckedAt - ttl, now - ttl,
      ).map((r) => r.id);
      if (ids.length) o.events.emit({ type: 'editions_expired', data: { ids } });
    }
    expiryCheckedAt = now;
  }

  function tick(): void {
    const now = clock.now();
    try {
      const slot = latestSlot(now);
      const seen = db.get('SELECT 1 AS x FROM schedule_slots WHERE slot_utc = ?', slot.utc);
      if (!seen) {
        if (now - slot.utc <= o.catchupMin * 60_000) {
          o.builds.trigger('scheduled', slot.utc);
        } else {
          db.run(`INSERT OR IGNORE INTO schedule_slots (slot_utc, label, outcome, build_id, decided_at) VALUES (?, ?, 'missed', NULL, ?)`,
            slot.utc, slot.label, now);
        }
      }
    } catch (e) {
      o.onError?.(e);
    }
    try {
      const r = o.retry === false ? null : nextRetry(db);
      if (r && now >= r.at && !db.get("SELECT 1 AS x FROM builds WHERE status = 'building'")) {
        o.builds.trigger(r.trigger, r.slotUtc ?? undefined, { retry: true });
      }
    } catch (e) {
      o.onError?.(e);
    }
    try {
      checkExpiry(now);
    } catch (e) {
      o.onError?.(e);
    }
  }

  function schedule(): void {
    if (!started) return;
    timer = clock.setTimeout(() => {
      timer = null;
      tick();
      schedule();
    }, TICK_MS);
  }

  return {
    tick,
    start() {
      if (started) return;
      started = true;
      tick();
      schedule();
    },
    stop() {
      started = false;
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
    },
    nextSlot: () => nextSlotAfter(clock.now()),
    nextRetry: () => {
      if (o.retry === false) return null;
      const r = nextRetry(db);
      return r ? { at: r.at, buildId: r.buildId } : null;
    },
  };
}
