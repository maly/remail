import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type HasAfter = { after(fn: () => void): void };

const stacks = new WeakMap<HasAfter, Array<() => void>>();

// Registers cleanup that runs LIFO after the test (node:test runs `after` hooks FIFO, which would
// remove a directory before the DB inside it is closed — fatal on Windows).
export function defer(t: HasAfter, fn: () => void): void {
  let stack = stacks.get(t);
  if (!stack) {
    const s: Array<() => void> = [];
    stack = s;
    stacks.set(t, s);
    t.after(() => {
      while (s.length) s.pop()!();
    });
  }
  stack.push(fn);
}

// Fresh temporary directory per test; never touches the real engine-data/.
export function tempDir(t: HasAfter): string {
  const dir = mkdtempSync(join(tmpdir(), 'remail-engine-test-'));
  defer(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
