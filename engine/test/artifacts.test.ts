import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalJson, createArtifactStore, sha256 } from '../src/artifacts.ts';
import { isEngineError } from '../src/errors.ts';
import { tempDir } from './fakes/tmp.ts';

test('canonicalJson sorts keys recursively and is stable', () => {
  const a = canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'č' }, u: undefined });
  assert.equal(a, '{"a":{"c":"č","d":[3,{"y":2,"z":1}]},"b":1}');
  assert.equal(canonicalJson({ a: { c: 'č', d: [3, { y: 2, z: 1 }] }, b: 1 }), a);
  assert.throws(() => canonicalJson({ x: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson(undefined), /not serializable/);
});

test('writeJson writes canonical JSON once (wx) and returns its hash', (t) => {
  const root = join(tempDir(t), 'artifacts');
  const store = createArtifactStore(root);
  const ref = store.writeJson('builds/1/input.json', { z: 1, a: 'ř' });
  const text = '{"a":"ř","z":1}';
  assert.deepEqual(ref, { path: 'builds/1/input.json', sha256: sha256(text), bytes: Buffer.byteLength(text) });
  assert.equal(readFileSync(join(root, 'builds', '1', 'input.json'), 'utf8'), text);
  if (process.platform !== 'win32') assert.equal(statSync(join(root, 'builds', '1', 'input.json')).mode & 0o777, 0o600);

  assert.throws(() => store.writeJson('builds/1/input.json', { other: true }), (e) => isEngineError(e, 'conflict'));
  assert.equal(readFileSync(join(root, 'builds', '1', 'input.json'), 'utf8'), text, 'existing file is never replaced');
  assert.deepEqual(readdirSync(join(root, 'builds', '1')), ['input.json'], 'no temp files left behind');
});

test('writeText and read round-trip; a corrupted or missing file is rejected', (t) => {
  const store = createArtifactStore(join(tempDir(t), 'artifacts'));
  const ref = store.writeText('builds/2/user.md', '# Podklady: 1 zpráv\n');
  assert.equal(store.read(ref), '# Podklady: 1 zpráv\n');

  writeFileSync(store.absPath(ref.path), '# Podklady: 2 zpráv\n');
  assert.throws(() => store.read(ref), (e) => isEngineError(e, 'conflict'));
  assert.throws(() => store.read({ ...ref, path: 'builds/2/missing.md' }), (e) => isEngineError(e, 'not_found'));
});

test('openStream hashes incrementally and publishes on close', (t) => {
  const store = createArtifactStore(join(tempDir(t), 'artifacts'));
  const s = store.openStream('calls/7/raw.sse');
  s.write('data: {"a":1}\n\n');
  s.write('data: [DONE]\n\n');
  assert.throws(() => store.read({ path: 'calls/7/raw.sse', sha256: '', bytes: 0 }), (e) => isEngineError(e, 'not_found'),
    'not visible before close');
  const ref = s.close();
  const all = 'data: {"a":1}\n\ndata: [DONE]\n\n';
  assert.deepEqual(ref, { path: 'calls/7/raw.sse', sha256: sha256(all), bytes: Buffer.byteLength(all) });
  assert.equal(store.read(ref), all);
  assert.throws(() => s.write('late'), /closed/);
  assert.throws(() => store.openStream('calls/7/raw.sse'), (e) => isEngineError(e, 'conflict'));
});

test('paths escaping the store are refused', (t) => {
  const store = createArtifactStore(join(tempDir(t), 'artifacts'));
  for (const bad of ['../x.json', 'a/../../x.json', '/etc/x', 'C:/x', 'a\\b', 'a//b', './a', '']) {
    assert.throws(() => store.writeText(bad, 'x'), (e) => isEngineError(e, 'bad_request'), bad);
  }
});
