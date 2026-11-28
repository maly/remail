// Stand-in for the lint rule from the architecture doc §13: mail-derived content is never inserted as HTML.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '.');
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
});

describe('source hygiene', () => {
  it('no raw HTML sinks, eval or inline style attributes in the app code', () => {
    for (const f of files(root)) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML|outerHTML|insertAdjacentHTML|document\.write|new Function|\beval\(/);
      expect(src, f).not.toMatch(/\bstyle=\{\{/); // CSP forbids inline styles; use classes
    }
  });
  it('engine types are imported as types only', () => {
    let seen = 0;
    for (const f of files(root)) {
      const src = readFileSync(f, 'utf8');
      const all = src.match(/from '[^']*src\/types\.ts'/g) ?? [];
      const typed = src.match(/import type \{[^}]*\} from '[^']*src\/types\.ts'/g) ?? [];
      expect(typed.length, f).toBe(all.length);
      seen += all.length;
    }
    expect(seen).toBeGreaterThan(5);
  });
});
