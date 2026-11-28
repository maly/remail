// Preloaded by `npm -w engine test` (--import): the tests never read the reader's local profile. Builds a copy of
// engine/frozen in which every *.example file stands in for its local-only original (profile-V*.md, PROVENANCE.json)
// and points ENGINE_FROZEN_DIR at it before any engine module is loaded. The real files are checked separately
// by the local-only test in provenance.test.ts.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REAL_FROZEN_DIR = fileURLToPath(new URL('../frozen/', import.meta.url));

if (!process.env.ENGINE_FROZEN_DIR) {
  const dir = mkdtempSync(join(tmpdir(), 'remail-frozen-'));
  const examples = new Set(readdirSync(REAL_FROZEN_DIR).filter((f) => f.endsWith('.example')).map((f) => f.slice(0, -'.example'.length)));
  for (const f of readdirSync(REAL_FROZEN_DIR)) {
    if (f.startsWith('.') || examples.has(f)) continue;            // local originals are replaced by their examples
    copyFileSync(join(REAL_FROZEN_DIR, f), join(dir, f.endsWith('.example') ? f.slice(0, -'.example'.length) : f));
  }
  process.env.ENGINE_FROZEN_DIR = dir;
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
}
