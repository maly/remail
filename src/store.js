import fs from 'node:fs';
import path from 'node:path';

// JSON helpers bound to a directory. Writes are atomic (tmp + rename) and files are
// created with mode 0600 (effective on POSIX; on Windows the user profile ACL applies).
export function jsonFiles(dir) {
  const file = (name) => path.join(dir, name);
  const readJson = (name, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file(name), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return fallback;
      throw e;
    }
  };
  const writeJson = (name, value) => {
    const tmp = file(name) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file(name));
  };
  return { file, readJson, writeJson };
}

// Plain JSON files in the (git-ignored) data directory: OAuth tokens and masking runs (no message text).
export function createStore(dir) {
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
  const { readJson, writeJson } = jsonFiles(dir);

  return {
    readTokens: () => readJson('tokens.json', {}),
    writeTokens: (tokens) => writeJson('tokens.json', tokens),
    readRun: (corpusId) => readJson(path.join('runs', `${corpusId}.json`), null),
    writeRun: (corpusId, run) => writeJson(path.join('runs', `${corpusId}.json`), run),
  };
}
