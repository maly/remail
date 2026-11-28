import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.ts';
import { recover } from '../src/instance.ts';
import { defer, tempDir } from './fakes/tmp.ts';

// A real process crash in the middle of the publication transaction (§14 Restart během publikace): the child is
// killed between UPDATE messages and COMMIT. WAL + synchronous=FULL discard the uncommitted transaction; after
// recovery the build is interrupted and every message of the snapshot is still pending.

const child = fileURLToPath(new URL('./fakes/crashChild.ts', import.meta.url));

test('process killed inside the publication transaction → nothing published, nothing lost', (t) => {
  const dir = tempDir(t);
  const r = spawnSync(process.execPath, [child, dir], { encoding: 'utf8', timeout: 60_000 });
  assert.ok(!r.stdout.includes('NOT KILLED'), `child was not killed: ${r.stderr}`);
  assert.ok(r.signal === 'SIGKILL' || r.status !== 0, `unexpected exit ${r.status} ${r.signal}`);

  const db = openDb(join(dir, 'engine.db'));
  defer(t, () => db.close());
  const before = db.get<{ status: string; snapshot_count: number }>('SELECT status, snapshot_count FROM builds WHERE id = 1')!;
  assert.equal(before.status, 'building');                        // the crash left the lock row behind
  assert.equal(before.snapshot_count, 2);
  const states = () => db.all<{ state: string }>('SELECT state FROM messages ORDER BY seq').map((x) => x.state);
  assert.deepEqual(states(), ['pending', 'pending']);              // the uncommitted UPDATE is gone

  const counts = recover(db, 'after-crash', Date.now());
  assert.equal(counts.builds, 1);
  const after = db.get<{ status: string; fail_reason: string }>('SELECT status, fail_reason FROM builds WHERE id = 1')!;
  assert.deepEqual({ ...after }, { status: 'failed', fail_reason: 'interrupted' });
  assert.deepEqual(states(), ['pending', 'pending']);
  assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM builds WHERE status = 'building'")!.n, 0);
});
