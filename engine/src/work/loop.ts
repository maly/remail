import type { Clock, Worker } from '../types.ts';

// Shared background loop of the Jev and segmentation workers: runs a pass on start, on kick() (after
// message ingest or a Jev result) and every `intervalMs` (deferred paid work retries after midnight or
// after settlement). One pass at a time; a kick during a pass schedules one more pass.
//
// A task returns 'pause' when the paid service is unavailable for now (budget or policy denied): the pass
// stops taking new tasks, nothing is recorded for the remaining messages and they stay queued.

export type TaskResult = 'next' | 'pause';
export interface Task { key: string; run(signal: AbortSignal): Promise<TaskResult> }

export interface LoopOptions {
  clock: Clock;
  intervalMs: number;
  timeoutMs: number;                 // per task; aborts with a TimeoutError reason
  concurrency: number;
  batch: number;                     // tasks per pass; a full batch triggers another pass
  pick(exclude: ReadonlySet<string>, limit: number): Task[];
  onError?(e: unknown): void;        // technical only; never message content
}

export interface LoopWorker extends Worker {
  runOnce(): Promise<void>;          // one pass (plus follow-ups); for tests and the composition root
  lastPaused(): boolean;             // the last finished pass stopped on 'pause' (budget or policy denied)
}

// A worker whose pick can be focused on given messages (seq): they go first and are eligible even when no longer pending.
// focus() returns the release; overlapping focuses are reference-counted.
export interface FocusWorker extends LoopWorker {
  focus(seqs: readonly number[]): () => void;
}

export function withFocus(focused: Map<number, number>, w: LoopWorker): FocusWorker {
  return {
    ...w,
    focus(seqs) {
      const own = [...new Set(seqs)];
      for (const s of own) focused.set(s, (focused.get(s) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        for (const s of own) {
          const n = (focused.get(s) ?? 1) - 1;
          if (n > 0) focused.set(s, n);
          else focused.delete(s);
        }
      };
    },
  };
}

export function createLoop(o: LoopOptions): LoopWorker {
  const inFlight = new Set<string>();
  const controllers = new Set<AbortController>();
  let running: Promise<void> | null = null;
  let again = false;
  let started = false;
  let timer: unknown = null;
  let lastPaused = false;

  async function runTask(t: Task): Promise<TaskResult> {
    const ctrl = new AbortController();
    controllers.add(ctrl);
    inFlight.add(t.key);
    const h = o.clock.setTimeout(() => ctrl.abort(new DOMException('task timeout', 'TimeoutError')), o.timeoutMs);
    try {
      return await t.run(ctrl.signal);
    } catch (e) {
      o.onError?.(e);
      return 'next';
    } finally {
      o.clock.clearTimeout(h);
      controllers.delete(ctrl);
      inFlight.delete(t.key);
    }
  }

  async function pass(): Promise<boolean> {
    let tasks: Task[];
    try {
      tasks = o.pick(inFlight, o.batch);
    } catch (e) {
      o.onError?.(e);
      return false;
    }
    let paused = false;
    let next = 0;
    const lane = async () => {
      while (!paused && next < tasks.length) {
        const t = tasks[next++];
        if ((await runTask(t)) === 'pause') paused = true;
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency, tasks.length)) }, lane));
    lastPaused = paused;
    return !paused && tasks.length >= o.batch;
  }

  function runOnce(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        if (await pass()) again = true;
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  function schedule(ms: number): void {
    if (!started) return;
    timer = o.clock.setTimeout(() => {
      timer = null;
      void runOnce().finally(() => schedule(o.intervalMs));
    }, ms);
  }

  return {
    runOnce,
    lastPaused: () => lastPaused,
    start() {
      if (started) return;
      started = true;
      schedule(0);
    },
    kick() {
      if (started) void runOnce();
    },
    async stop() {
      started = false;
      if (timer !== null) o.clock.clearTimeout(timer);
      timer = null;
      for (const c of controllers) c.abort(new DOMException('worker stopped', 'AbortError'));
      await running;
    },
  };
}
