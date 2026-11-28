import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { isEngineError } from '../src/errors.ts';
import { A, B, at, edition, flush, item, testEngine } from './harness.ts';

// Replay and rerun (§14 Replay a rerun): replay rebuilds the identical view from the stored validated output and the
// assembler version; rerun calls the editor again over the frozen request as a separate diagnostic run that never
// touches builds, messages or published editions, and is paid from the budget (kind 'rerun').

async function published(t: Parameters<typeof testEngine>[0]) {
  const env = testEngine(t);
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z'), body: 'Odkaz https://example.com/a' });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z') });
  env.or.push({ content: edition({ stalo_se: [item('A', ['#1'], { links: [{ label: 'a', ref: '[URL1]' }] })], dalsi: [item('B', ['#2'])] }) });
  const r = await env.run() as { buildId: number };
  assert.equal(env.build(r.buildId).status, 'published');
  return { env, id: r.buildId };
}

const frozenState = (env: ReturnType<typeof testEngine>) => JSON.stringify([
  env.s.db.all('SELECT * FROM builds ORDER BY id'), env.s.db.all('SELECT * FROM messages ORDER BY seq'),
  env.s.db.all('SELECT * FROM build_messages ORDER BY build_id, ref_n')]);

test('replay is identical and writes nothing; a corrupted output fails the hash check', async (t) => {
  const { env, id } = await published(t);
  const before = frozenState(env);
  const r = env.s.diag.replay(id);
  assert.deepEqual(r, { identical: true, expected: env.build(id).view_sha256, actual: env.build(id).view_sha256 });
  assert.equal(frozenState(env), before);

  const out = join(env.dir, 'artifacts', 'builds', String(id), 'output.json');
  chmodSync(out, 0o600);
  writeFileSync(out, readFileSync(out, 'utf8').replace('"A"', '"Z"'));
  assert.throws(() => env.s.diag.replay(id), (e) => isEngineError(e, 'conflict'));
  assert.throws(() => env.s.diag.replay(999), (e) => isEngineError(e, 'not_found'));
});

test('rerun: separate diagnostic run over the frozen request; builds and messages unchanged; budget reserved', async (t) => {
  const { env, id } = await published(t);
  const before = frozenState(env);
  const viewBefore = JSON.stringify(env.s.queries.view(id));
  env.or.push({ content: edition({ dalsi: [item('Jiné podání', ['#1', '#2'])] }) });
  const r = await env.s.diag.rerun(id);
  assert.equal(r.status, 'ok');
  assert.equal(frozenState(env), before);
  assert.equal(JSON.stringify(env.s.queries.view(id)), viewBefore);
  // Identical frozen input (system and user messages).
  assert.deepEqual(env.or.bodies[1].messages, env.or.bodies[0].messages);
  const row = env.s.db.get<{ status: string; call_id: number; artifact_dir: string; view_sha256: string; override_json: string | null }>(
    'SELECT * FROM reruns WHERE id = ?', r.rerunId)!;
  assert.equal(row.status, 'ok');
  assert.equal(row.override_json, null);
  assert.notEqual(row.view_sha256, env.build(id).view_sha256);
  for (const f of ['request.json', 'raw.sse', 'output.json', 'validation.json', 'view.json']) {
    assert.ok(existsSync(join(env.dir, 'artifacts', row.artifact_dir, f)), f);
  }
  const call = env.s.db.get<{ kind: string; rerun_id: number; build_id: number | null; budget_id: number }>('SELECT * FROM model_calls WHERE id = ?', row.call_id)!;
  assert.equal(call.kind, 'rerun');
  assert.equal(call.rerun_id, r.rerunId);
  assert.equal(call.build_id, null);
  assert.equal(env.s.db.get<{ kind: string }>('SELECT kind FROM budget_ledger WHERE id = ?', call.budget_id)!.kind, 'rerun');
});

test('rerun overrides: allowed parameters are stored; a model change is refused by policy; invalid output; one at a time', async (t) => {
  const { env, id } = await published(t);
  env.or.push({ content: edition({ dalsi: [item('X', ['#1'])] }) });
  const r1 = await env.s.diag.rerun(id, { maxTokens: 64_000, effort: 'low' });
  assert.equal(r1.status, 'ok');
  assert.equal(env.or.bodies.at(-1)!.max_tokens, 64_000);
  assert.deepEqual(env.or.bodies.at(-1)!.reasoning, { effort: 'low' });
  assert.equal(env.s.db.get<{ override_json: string }>('SELECT override_json FROM reruns WHERE id = ?', r1.rerunId)!.override_json,
    '{"effort":"low","maxTokens":64000}');

  const calls = env.or.completeCalls;
  const r2 = await env.s.diag.rerun(id, { model: 'other/model' });
  assert.equal(r2.status, 'failed');
  assert.equal(env.or.completeCalls, calls);                                  // nothing sent
  assert.equal(env.s.db.get<{ status: string }>('SELECT m.status FROM reruns r JOIN model_calls m ON m.id = r.call_id WHERE r.id = ?', r2.rerunId)!.status, 'policy_denied');

  env.or.push({ content: edition({ dalsi: [item('X', ['#77'])] }) });
  assert.equal((await env.s.diag.rerun(id)).status, 'invalid');

  await assert.rejects(env.s.diag.rerun(id, { temperature: 1 } as never), (e) => isEngineError(e, 'bad_request'));
  env.or.push({ content: edition({ dalsi: [item('X', ['#1'])] }), delayMs: 1000 });
  const running = env.s.diag.rerun(id);
  await flush();
  await assert.rejects(env.s.diag.rerun(id), (e) => isEngineError(e, 'busy'));
  env.clock.advance(1000);
  assert.equal((await running).status, 'ok');
  assert.equal(env.build(id).status, 'published');
});
