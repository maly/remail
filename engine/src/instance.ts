import { randomUUID } from 'node:crypto';
import { sleep } from './clock.ts';
import { getMeta, setMeta } from './db.ts';
import { EngineError } from './errors.ts';
import type { Clock, Db, Ms } from './types.ts';

// Single-instance guard and restart recovery (architecture §8.6). Must finish before the
// scheduler, workers and API start.

export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_FRESH_MS = 30_000;
export const TAKEOVER_WAIT_MS = 35_000;

interface InstanceMeta { bootId: string; heartbeatAt: Ms }

export interface RecoveryCounts { builds: number; calls: number; reservations: number }

export interface InstanceOptions {
  db: Db;
  clock: Clock;
  bootId?: string;
  onLost?: () => void;              // another process took over the DB; the caller must shut down
}

export interface Instance {
  readonly bootId: string;
  start(): Promise<{ waitedMs: number; recovered: RecoveryCounts }>;
  heartbeat(): void;
  isOwner(): boolean;                // checks the claim now; on loss behaves like a heartbeat that found it lost
  stop(): void;
}

// Ownership check for operational writes and paid calls (architecture §8.6). A process is the owner unless the claim
// names another boot: after a takeover the old process must not start, publish or pay for anything, even before its
// next heartbeat notices the loss. (No claim at all = clean shutdown or a test without an Instance.)
export function ownsDb(db: Db, bootId: string): boolean {
  const cur = getMeta<InstanceMeta>(db, 'instance');
  return !cur || cur.bootId === bootId;
}

// Marks everything a previous process left in flight. Rows of the current boot are never touched.
export function recover(db: Db, bootId: string, now: Ms): RecoveryCounts {
  return db.tx(() => {
    const builds = db.run(
      `UPDATE builds SET status = 'failed', fail_reason = 'interrupted', fail_detail = 'restart', finished_at = ?
        WHERE status = 'building' AND boot_id != ?`, now, bootId).changes;
    const calls = db.run(
      `UPDATE model_calls SET status = 'interrupted', finished_at = coalesce(finished_at, ?)
        WHERE status = 'started' AND boot_id != ?`, now, bootId).changes;
    const reservations = db.run(
      `UPDATE budget_ledger SET status = 'unknown', settled_at = ?
        WHERE status = 'open' AND boot_id != ?`, now, bootId).changes;
    return { builds, calls, reservations };
  });
}

export function createInstance(o: InstanceOptions): Instance {
  const { db, clock } = o;
  const bootId = o.bootId ?? randomUUID();
  let timer: unknown = null;
  let running = false;

  const read = () => getMeta<InstanceMeta>(db, 'instance');

  function schedule(): void {
    timer = clock.setTimeout(() => {
      timer = null;
      if (!running) return;
      try {
        instance.heartbeat();
      } catch {
        // A transient DB error must not kill the timer; the next beat retries.
      }
      if (running) schedule();
    }, HEARTBEAT_INTERVAL_MS);
  }

  function lose(): void {
    if (!running) return;
    running = false;
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    o.onLost?.();
  }

  const instance: Instance = {
    bootId,

    async start() {
      if (running) throw new Error('instance already started');
      let waitedMs = 0;
      const seen = read();
      if (seen && seen.bootId !== bootId && clock.now() - seen.heartbeatAt < HEARTBEAT_FRESH_MS) {
        // Possibly alive: wait longer than the freshness window, then take over only if it did not beat.
        await sleep(clock, TAKEOVER_WAIT_MS);
        waitedMs = TAKEOVER_WAIT_MS;
      }
      const now = clock.now();
      const recovered = db.tx(() => {
        // Checked inside the write transaction, so two starting processes cannot both claim the DB.
        const cur = read();
        const unchanged = !!seen && !!cur && cur.bootId === seen.bootId && cur.heartbeatAt === seen.heartbeatAt;
        if (cur && cur.bootId !== bootId && !unchanged) {
          throw new EngineError('conflict', 'another engine instance is running on this database');
        }
        setMeta(db, 'instance', { bootId, heartbeatAt: now } satisfies InstanceMeta);
        return recover(db, bootId, now);
      });
      running = true;
      schedule();
      return { waitedMs, recovered };
    },

    heartbeat() {
      const lost = db.tx(() => {
        const cur = read();
        if (cur && cur.bootId !== bootId) return true;
        setMeta(db, 'instance', { bootId, heartbeatAt: clock.now() } satisfies InstanceMeta);
        return false;
      });
      if (lost) lose();
    },

    isOwner() {
      if (ownsDb(db, bootId)) return true;
      lose();
      return false;
    },

    // Clean shutdown: releases the claim so the next start does not have to wait.
    stop() {
      running = false;
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      db.tx(() => {
        const cur = read();
        if (cur?.bootId === bootId) db.run("DELETE FROM meta WHERE key = 'instance'");
      });
    },
  };
  return instance;
}
