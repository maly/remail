import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { A, B, at, edition, item, testEngine } from './harness.ts';

// Editorial delta (spec §3.2, §14): a late-synced message with an old internalDate enters the next delta; two
// consecutive snapshots never carry content over.

const read = (dir: string, id: number, f: string) => readFileSync(join(dir, 'artifacts', 'builds', String(id), f), 'utf8');

test('late-synced message with an old internalDate enters the next snapshot', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'new1', internalDate: at('2026-11-26T07:00:00Z') });
  env.or.push({ content: edition({ dalsi: [item('Nová', ['#1'])] }) });
  const r1 = await env.run() as { buildId: number };
  assert.equal(env.build(r1.buildId).status, 'published');

  // Synced only now, but received days before E1 (e.g. moved from another folder, delayed delivery).
  env.clock.advance(3_600_000);
  env.deliver(B, { id: 'old', internalDate: at('2026-11-20T10:00:00Z'), labelIds: [] });
  env.or.push({ content: edition({ dalsi: [item('Stará', ['#1'])] }) });
  const r2 = await env.run() as { buildId: number };
  assert.equal(env.build(r2.buildId).status, 'published');
  assert.deepEqual(env.snapshot(r2.buildId), [`${B}/old`]);
  assert.deepEqual(env.pending(), []);
  assert.match(read(env.dir, r2.buildId, 'user.md'), /Přijato: 20\. 11\. 2026 11:00/);
});

test('two consecutive snapshots: no carry-over of content, history or previous edition', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'x', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Projekt Alfa – zadání', body: 'Tajné heslo projektu je Modrásova.' });
  env.or.push({ content: edition({ potrebuje: [item('Projekt Alfa', ['#1'])] }) });
  const r1 = await env.run() as { buildId: number };
  env.clock.advance(3_600_000);
  env.deliver(A, { id: 'y', internalDate: at('2026-11-26T08:30:00Z'), subject: 'Re: Projekt Beta', body: 'Ano, souhlasím.' });
  env.or.push({ content: edition({ dalsi: [item('Souhlas', ['#1'])] }) });
  const r2 = await env.run() as { buildId: number };
  assert.equal(env.build(r2.buildId).status, 'published');

  const overlap = env.s.db.get<{ n: number }>(
    `SELECT count(*) AS n FROM build_messages a JOIN build_messages b ON a.message_seq = b.message_seq WHERE a.build_id = ? AND b.build_id = ?`,
    r1.buildId, r2.buildId)!.n;
  assert.equal(overlap, 0);
  const user2 = read(env.dir, r2.buildId, 'user.md');
  const system2 = read(env.dir, r2.buildId, 'system.md');
  for (const leak of ['Alfa', 'Modrásova']) {
    assert.ok(!user2.includes(leak), `user.md of E2 contains ${leak}`);
    assert.ok(!system2.includes(leak), `system.md of E2 contains ${leak}`);
  }
  assert.match(user2, /^# Podklady: 1 zpráva/);
  assert.match(system2, /zahrnuje 1 zprávu, která dosud nebyla zahrnuta do žádného vydání/);
  // The second request contains only E2 material.
  const req2 = JSON.stringify(env.or.bodies[1]);
  assert.ok(!req2.includes('Alfa') && req2.includes('Projekt Beta'));
});

test('failed and empty builds consume nothing; reflexive display consumes nothing', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'm', internalDate: at('2026-11-26T06:00:00Z') });
  env.or.push({ httpStatus: 502 });
  await env.run();
  assert.deepEqual(env.pending(), [`${A}/m`]);
  env.s.queries.status();
  env.s.queries.list();
  assert.deepEqual(env.pending(), [`${A}/m`]);
  env.or.push({ content: edition({ dalsi: [item('M', ['#1'])] }) });
  const r = await env.run() as { buildId: number };
  assert.deepEqual(env.snapshot(r.buildId), [`${A}/m`]);
  const r3 = await env.run() as { buildId: number };
  assert.equal(env.build(r3.buildId).status, 'empty');
});
