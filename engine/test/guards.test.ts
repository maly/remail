import test from 'node:test';
import assert from 'node:assert/strict';
import { setMeta } from '../src/db.ts';
import { publishTx } from '../src/edition/publish.ts';
import { createValidator } from '../src/edition/validate.ts';
import { isEngineError } from '../src/errors.ts';
import { createInstance } from '../src/instance.ts';
import { loadFrozen } from '../src/text/pipeline.ts';
import type { InputManifest } from '../src/types.ts';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// Review findings C3 (ownership after takeover), C4 (deadline exceeded during synchronous work) and C5 (no mail-derived
// text in technical errors).

const SENTINEL = 'MAIL-SENTINEL private mail text';

function three(env: Env) {
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Faktura 1142', body: 'Splatnost 5. 12.' });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Oprava vodovodu', body: 'Ve čtvrtek nepoteče voda.' });
  env.deliver(A, { id: 'a2', internalDate: at('2026-11-26T07:00:00Z'), subject: 'Schůze spolku', body: 'Pošli návrh rozpočtu do pátku.' });
}
const OK = edition({ stalo_se: [item('Nepoteče voda', ['#2'])], potrebuje: [item('Návrh', ['#3'])], dalsi: [item('Faktura', ['#1'])] });

// Process A (the harness services, boot env.s.bootId) holds the claim but is paused; after > 30 s a second instance B
// takes the database over and recovers. A then resumes without having seen a heartbeat.
async function takeover(env: Env): Promise<string> {
  setMeta(env.s.raw, 'instance', { bootId: env.s.bootId, heartbeatAt: env.clock.now() });
  env.clock.advance(31_000);
  const b = createInstance({ db: env.s.raw, clock: env.clock, bootId: 'boot-B' });
  await b.start();
  // B's heartbeat timer is not needed here; stop() would delete B's claim, so the timer is left to the fake clock.
  return b.bootId;
}

test('C3: after a takeover the old process cannot start a build', async (t) => {
  const env = testEngine(t);
  three(env);
  await takeover(env);
  env.or.push({ content: OK });
  assert.throws(() => env.s.builds.trigger('adhoc'), (e: unknown) => isEngineError(e) && e.code === 'conflict');
  await env.s.builds.whenIdle();
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 0);
  assert.equal(env.or.completeCalls, 0);
});

test('C3: after a takeover the old process cannot publish a build of its boot', async (t) => {
  const env = testEngine(t);
  await takeover(env);
  const now = env.clock.now();
  const id = env.s.raw.run(`INSERT INTO builds (trigger, status, phase, boot_id, started_at, deadline_at, snapshot_count)
    VALUES ('adhoc', 'building', 'publish', ?, ?, ?, 0)`, env.s.bootId, now, now + 600_000).lastInsertRowid;
  const r = publishTx(env.s.db, {
    buildId: id, bootId: env.s.bootId, now: () => env.clock.now(), publishedAt: now, outputSha256: 'o', viewSha256: 'v',
    assemblerVersion: 1, itemIds: [], timingsJson: () => '{}',
  });
  assert.equal(r.ok, false);
  assert.equal(env.build(id).status, 'building');
});

test('C3: after a takeover the old process neither reserves nor sends model calls', async (t) => {
  const env = testEngine(t);
  await takeover(env);
  env.jev.push({});
  const j = await env.s.runner.runJev({ model: 'jev-1.14.0', state: { subject: 's', body: 'b' }, questions: {} },
    { messageSeq: null as unknown as number, signal: new AbortController().signal });
  assert.notEqual(j.status, 'ok');
  assert.equal(env.jev.requests.length, 0);
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM budget_ledger')!.n, 0);
});

// Time passes while the event loop is blocked: clock.now() moves, the build timer is not delivered.
function blockedClock(env: Env): (ms: number) => void {
  const real = env.clock.now.bind(env.clock);
  let skew = 0;
  env.clock.now = () => real() + skew;
  return (ms) => { skew += ms; };
}

test('C4: deadline exceeded during the synchronous freeze (editor input + artifacts) → no reservation, no send, timeout', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ httpStatus: 400 });
  const block = blockedClock(env);
  // The pipeline object is frozen; the frozen input artifact is written synchronously right after editorInput().
  const store = env.s.artifacts;
  const write = store.writeJson.bind(store);
  store.writeJson = (path, v) => { const r = write(path, v); if (path.endsWith('/input.json')) block(600_001); return r; };
  const r = await env.run() as { buildId: number };
  assert.equal(env.or.completeCalls, 0);
  assert.equal(env.s.db.get<{ n: number }>("SELECT count(*) AS n FROM budget_ledger WHERE kind = 'editor'")!.n, 0);
  assert.equal(env.build(r.buildId).status, 'failed');
  assert.equal(env.build(r.buildId).fail_reason, 'timeout');
  assert.equal(env.pending().length, 3);
});

test('C4: deadline exceeded while the runner awaits the policy check → nothing reserved or sent', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ httpStatus: 400 });
  const block = blockedClock(env);
  const get = env.or.get.bind(env.or);
  env.or.get = async (p: string) => { block(600_001); return get(p); };
  const r = await env.run() as { buildId: number };
  assert.equal(env.or.completeCalls, 0);
  assert.equal(env.s.db.get<{ n: number }>("SELECT count(*) AS n FROM budget_ledger WHERE kind = 'editor'")!.n, 0);
  assert.equal(env.build(r.buildId).fail_reason, 'timeout');
});

test('C5: unknown property names never reach validation errors or fail_detail', async (t) => {
  const v = createValidator(loadFrozen().editorSchema);
  const manifest = { refs: [], links: {} } as unknown as InputManifest;
  const nested = { title: 'T', summary: 'S', detail: '', sources: ['#1'], links: [], [SENTINEL]: 'x' };
  for (const raw of [
    { rubriky: { stalo_se: [], potrebuje: [], zajimave: [], dalsi: [] }, [SENTINEL]: 1 },
    { rubriky: { stalo_se: [], potrebuje: [], zajimave: [], dalsi: [], [SENTINEL]: [] } },
    { rubriky: { stalo_se: [nested], potrebuje: [], zajimave: [], dalsi: [] } },
  ]) {
    const r = v(raw, manifest, 'stop');
    assert.equal(r.ok, false);
    assert.ok(r.errors.length > 0);
    for (const e of r.errors) assert.ok(!e.includes('MAIL-SENTINEL'), e);
  }

  const env = testEngine(t);
  three(env);
  env.or.push({ content: JSON.stringify({ rubriky: { stalo_se: [], potrebuje: [], zajimave: [], dalsi: [] }, [SENTINEL]: 1 }) });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.fail_reason, 'invalid_output');
  assert.match(b.fail_detail!, /additionalProperties/);
  assert.ok(!b.fail_detail!.includes('MAIL-SENTINEL'), b.fail_detail!);
});

test('C5: a provider error message never reaches fail_detail', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ content: '{"rubriky":', streamError: SENTINEL });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.status, 'failed');
  assert.ok(!(b.fail_detail ?? '').includes('MAIL-SENTINEL'), String(b.fail_detail));
});

test('C3: Instance.isOwner() detects a takeover immediately and reports the loss once', async (t) => {
  const env = testEngine(t);
  let lost = 0;
  const a = createInstance({ db: env.s.raw, clock: env.clock, bootId: 'boot-A', onLost: () => { lost++; } });
  await a.start();
  assert.equal(a.isOwner(), true);
  setMeta(env.s.raw, 'instance', { bootId: 'boot-B', heartbeatAt: env.clock.now() });
  assert.equal(a.isOwner(), false);
  assert.equal(a.isOwner(), false);
  assert.equal(lost, 1);
});
