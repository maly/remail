import type { Clock, Ms } from '../../src/types.ts';

interface Timer { id: number; at: Ms; fn: () => void }

// Deterministic Clock for tests: time moves only via set()/advance(), timers fire in due order.
export class FakeClock implements Clock {
  #now: Ms;
  #seq = 0;
  #timers = new Map<number, Timer>();

  constructor(start: Ms | string = Date.UTC(2026, 10, 26, 8, 0)) {
    this.#now = typeof start === 'string' ? Date.parse(start) : start;
    if (!Number.isFinite(this.#now)) throw new Error('FakeClock: invalid start');
  }

  now(): Ms {
    return this.#now;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.#seq;
    this.#timers.set(id, { id, at: this.#now + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(h: unknown): void {
    this.#timers.delete(h as number);
  }

  get pendingTimers(): number {
    return this.#timers.size;
  }

  // Moves time forward, firing every timer due on the way (including ones scheduled by fired timers).
  advance(ms: number): void {
    const target = this.#now + ms;
    for (;;) {
      let next: Timer | undefined;
      for (const t of this.#timers.values()) {
        if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
      }
      if (!next) break;
      this.#timers.delete(next.id);
      this.#now = Math.max(this.#now, next.at);
      next.fn();
    }
    this.#now = target;
  }

  // Jumps to an absolute instant (forward only), firing due timers.
  set(at: Ms | string): void {
    const ms = typeof at === 'string' ? Date.parse(at) : at;
    if (ms < this.#now) throw new Error('FakeClock: time cannot go backwards');
    this.advance(ms - this.#now);
  }
}
