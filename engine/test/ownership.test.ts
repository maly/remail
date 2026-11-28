import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { composeEngine } from '../src/compose.ts';
import { loadConfig } from '../src/config.ts';
import { setMeta } from '../src/db.ts';
import { FakeClock } from './fakes/fakeClock.ts';
import { FakeGmail } from './fakes/fakeGmail.ts';
import { FakeJev } from './fakes/fakeJev.ts';
import { FakeOpenRouter } from './fakes/fakeOpenRouter.ts';
import { call, freePort } from './fakes/http.ts';
import { defer, tempDir } from './fakes/tmp.ts';
import { A, B, at, resolveBootstrap } from './harness.ts';

// Review C3 wiring in the composition root: once another process owns the database, this engine stops its scheduler,
// poller and workers, and the API refuses every mutation (no build, no feedback, no bootstrap step, no rerun).

test('lost ownership: API mutations refused, sync writes nothing, engine stops', async (t) => {
  const dir = tempDir(t);
  const port = await freePort();
  const config = loadConfig({ ENGINE_DATA_DIR: join(dir, 'data'), ENGINE_PORT: String(port) }, dir);
  const clock = new FakeClock('2026-11-26T11:00:00Z');
  const gmail = new FakeGmail([A, B]);
  const log: string[] = [];
  const engine = await composeEngine(config, { clock, gmail: { port: gmail, oauth: null }, openRouter: new FakeOpenRouter(clock),
    jev: new FakeJev(), webDir: null, log: (l) => log.push(l) });
  defer(t, () => { void engine.stop(); });
  resolveBootstrap(engine.db, clock.now());
  await engine.start();
  await engine.poller.stop();

  // Another instance takes over.
  setMeta(engine.db, 'instance', { bootId: 'boot-other', heartbeatAt: clock.now() });
  gmail.deliver(A, { id: 'after-loss', internalDate: at('2026-11-26T10:59:00Z') });

  const r = await call(port, 'POST', '/api/editions');
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'conflict');
  const s = await engine.sync.syncAll();
  assert.ok(s.every((x) => !x.ok), 'sync refused');
  assert.equal(engine.db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE gmail_id = 'after-loss'")!.n, 0);
  assert.equal(engine.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 0);
  // The sync detected the loss (isOwner → onLost): the engine shuts itself down.
  assert.ok(log.some((l) => l.includes('another process took over')));
  await engine.stop();
  await new Promise((r) => setImmediate(r));
  assert.equal(process.exitCode, 1, 'the process reports the loss');
  process.exitCode = undefined;           // the test runner itself must not fail because of the simulated loss
  void B;
});
