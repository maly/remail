import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { A, B, at, edition, flush, item, testEngine, USD, type Env } from './harness.ts';

// Build orchestration end to end over the real WP1–WP4 services with fakes (§14: automatic/ad hoc run, message during
// the build, account outage, editor error/timeout/invalid reference, budget refusal, instrumentation).

function three(env: Env) {
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Faktura 1142', body: 'Splatnost 5. 12.' });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Oprava vodovodu', body: 'Ve čtvrtek nepoteče voda.' });
  env.deliver(A, { id: 'a2', internalDate: at('2026-11-26T07:00:00Z'), subject: 'Schůze spolku', body: 'Pošli návrh rozpočtu do pátku.' });
}

const OK = edition({
  stalo_se: [item('Nepoteče voda', ['#2'])],
  potrebuje: [item('Návrh rozpočtu do pátku', ['#3'])],
  dalsi: [item('Faktura', ['#1'])],
});

test('happy path: sync → snapshot → freeze → one editor call → validate → assemble → atomic publication', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ content: OK });
  const r = await env.run('adhoc');
  assert.equal(r.started, true);
  const id = (r as { buildId: number }).buildId;
  const b = env.build(id);
  assert.equal(b.status, 'published', String(b.fail_detail));
  assert.equal(b.phase, 'done');
  assert.equal(b.snapshot_count, 3);
  assert.equal(b.incomplete, 0);
  assert.deepEqual(env.snapshot(id), [`${A}/a1`, `${B}/b1`, `${A}/a2`]);   // internal_date order
  assert.deepEqual(env.pending(), []);
  assert.equal(env.editorCalls(), 1);

  // Instrumentation: every phase timed, artifacts written, call recorded with request and times.
  const timings = JSON.parse(b.timings_json!);
  for (const k of ['sync', 'snapshot', 'freeze', 'editor', 'validate', 'assemble', 'publish', 'total']) assert.equal(typeof timings[k], 'number', k);
  assert.equal(timings.metrics.messages, 3);
  for (const f of ['snapshot.json', 'prepared.json', 'input.json', 'system.md', 'user.md', 'request.json', 'raw.sse', 'output.json',
    'validation.json', 'view.json', 'timings.json']) {
    assert.ok(existsSync(join(env.dir, 'artifacts', 'builds', String(id), f)), f);
  }
  const call = env.s.db.get<{ status: string; request_path: string; budget_id: number; cost_micro: number }>(
    'SELECT * FROM model_calls WHERE build_id = ?', id)!;
  assert.equal(call.status, 'ok');
  assert.ok(call.request_path && call.budget_id && call.cost_micro > 0);
  assert.ok(b.config_sha256 && b.input_sha256 && b.output_sha256 && b.view_sha256);

  const view = env.s.queries.view(id);
  assert.deepEqual(view.sections.map((s) => s.key), ['stalo_se', 'potrebuje', 'zajimave', 'dalsi']);
  assert.equal(view.label, 'mimořádné');
  assert.equal(view.publishedAt, b.published_at);
  assert.deepEqual(env.s.queries.list().map((e) => e.id), [id]);
  assert.ok(env.s.seen.some((e) => e.type === 'edition_published' && e.data.id === id));
  // The editor request carries the frozen schema, the system prompt and the snapshot only.
  const body = env.or.bodies[0];
  assert.equal((body.response_format as { json_schema: { name: string } }).json_schema.name, 'edition');
  assert.match(body.messages[1].content, /^# Podklady: 3 zprávy/);
});

test('empty delta: build ends as empty, no editor call, no edition', async (t) => {
  const env = testEngine(t);
  const r = await env.run('adhoc');
  const b = env.build((r as { buildId: number }).buildId);
  assert.equal(b.status, 'empty');
  assert.equal(env.editorCalls(), 0);
  assert.deepEqual(env.s.queries.list(), []);
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM model_calls')!.n, 0);
});

test('at most one active build: a second trigger is busy and names the running build', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ content: OK, delayMs: 1000 });
  const r1 = env.s.builds.trigger('adhoc');
  const r2 = env.s.builds.trigger('adhoc');
  assert.equal(r1.started, true);
  assert.deepEqual(r2, { started: false, code: 'busy', buildId: (r1 as { buildId: number }).buildId });
  await flush();
  env.clock.advance(1000);
  await env.s.builds.whenIdle();
  assert.equal(env.build((r1 as { buildId: number }).buildId).status, 'published');
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 1);
});

test('no build before the bootstrap is resolved', (t) => {
  const env = testEngine(t, { resolved: false });
  assert.deepEqual(env.s.builds.trigger('adhoc'), { started: false, code: 'bootstrap_unresolved' });
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 0);
});

test('message received during the build belongs to the next snapshot', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ content: OK, delayMs: 60_000 });
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await flush();
  assert.equal(env.build(r.buildId).phase, 'editor');
  env.deliver(B, { id: 'late', internalDate: at('2026-11-26T07:59:00Z') });
  await env.s.sync.syncAll();
  env.clock.advance(60_000);
  await env.s.builds.whenIdle();
  assert.equal(env.build(r.buildId).status, 'published');
  assert.deepEqual(env.pending(), [`${B}/late`]);
  assert.ok(!env.snapshot(r.buildId).includes(`${B}/late`));
});

test('account outage: edition from available mail, marked incomplete, cursor of the failed account kept', async (t) => {
  const env = testEngine(t);
  await env.s.sync.syncAll();                                    // cursors for A and B
  const cursorB = env.s.db.get<{ history_id: string }>('SELECT history_id FROM accounts WHERE account = ?', B)!.history_id;
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T07:00:00Z') });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T07:10:00Z') });
  env.gmail.fail(B, 'listHistory', 'invalid_grant');
  env.or.push({ content: edition({ dalsi: [item('Zpráva', ['#1'])] }) });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.status, 'published', String(b.fail_detail));
  assert.equal(b.incomplete, 1);
  assert.deepEqual(env.snapshot(r.buildId), [`${A}/a1`]);
  const acc = env.s.db.get<{ history_id: string; status: string }>('SELECT history_id, status FROM accounts WHERE account = ?', B)!;
  assert.equal(acc.history_id, cursorB);
  assert.equal(acc.status, 'needs_reauth');
  const view = env.s.queries.view(r.buildId);
  assert.deepEqual(view.incompleteAccounts, [{ account: B, reason: 'vypršela autorizace' }]);
  assert.match(readFileSync(join(env.dir, 'artifacts', 'builds', String(r.buildId), 'system.md'), 'utf8'),
    /Schránku b@example\.test se nepodařilo synchronizovat/);
  assert.equal(env.s.queries.list()[0].incomplete, true);
  // The next sync picks the account up again without loss.
  await env.s.sync.syncAll();
  assert.deepEqual(env.pending(), [`${B}/b1`]);
});

test('content still retrying: not in the snapshot, counted as unavailable, edition incomplete', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'ok', internalDate: at('2026-11-26T07:00:00Z') });
  env.deliver(A, { id: 'broken', internalDate: at('2026-11-26T07:05:00Z') });
  env.gmail.fail(A, 'getFull', 'http500', { id: 'broken', times: 2 });
  env.or.push({ content: edition({ dalsi: [item('Zpráva', ['#1'])] }) });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.status, 'published', String(b.fail_detail));
  assert.equal(b.unavailable_count, 1);
  assert.equal(b.incomplete, 1);
  assert.deepEqual(env.pending(), [`${A}/broken`]);
  assert.equal(env.s.queries.view(r.buildId).unavailableCount, 1);
});

for (const [name, scripted, reason] of [
  ['HTTP 500', { httpStatus: 500 }, 'editor_error'],
  ['truncated (length)', { content: OK, stop: 'length' }, 'truncated'],
  ['not JSON', { content: '{"rubriky": ' }, 'invalid_output'],
  ['missing section', { content: JSON.stringify({ rubriky: { stalo_se: [], potrebuje: [], zajimave: [] } }) }, 'invalid_output'],
  ['unknown source #99', { content: edition({ dalsi: [item('X', ['#99'])] }) }, 'invalid_output'],
  ['snippet of an unsegmented message #3.7', { content: edition({ dalsi: [item('X', ['#3.7'])] }) }, 'invalid_output'],
  ['empty summary', { content: edition({ dalsi: [item('X', ['#1'], { summary: '  ' })] }) }, 'invalid_output'],
  ['transport error', { transportError: true }, 'editor_error'],
] as const) {
  test(`editor failure (${name}) → no publication, delta kept`, async (t) => {
    const env = testEngine(t);
    three(env);
    env.or.push(scripted);
    const r = await env.run() as { buildId: number };
    const b = env.build(r.buildId);
    assert.equal(b.status, 'failed');
    assert.equal(b.fail_reason, reason);
    assert.equal(env.pending().length, 3);
    assert.deepEqual(env.s.queries.list(), []);
    assert.equal(env.s.queries.status().lastFailure?.reason, reason);
    assert.ok(env.s.db.get('SELECT 1 AS x FROM model_calls WHERE build_id = ?', r.buildId), 'call recorded');
    assert.equal(typeof JSON.parse(b.timings_json!).total, 'number');
    // The delta is still there: the next build publishes it.
    env.or.push({ content: OK });
    const r2 = await env.run() as { buildId: number };
    assert.equal(env.build(r2.buildId).status, 'published');
    assert.deepEqual(env.pending(), []);
  });
}

test('foreign link reference ([URLm] of a message that is not a source) → invalid_output', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z'), body: 'Odkaz https://example.com/a' });
  env.deliver(A, { id: 'a2', internalDate: at('2026-11-26T06:00:00Z'), body: 'Jiný odkaz https://example.com/b' });
  env.or.push({ content: edition({ dalsi: [item('X', ['#1'], { links: [{ label: 'b', ref: '[URL2]' }] })] }) });
  const r = await env.run() as { buildId: number };
  assert.equal(env.build(r.buildId).fail_reason, 'invalid_output');
  assert.match(env.build(r.buildId).fail_detail!, /\[URL2\] belongs to #2/);
  assert.equal(env.pending().length, 2);
});

test('timeout 600 s: the hanging editor is aborted, the build fails, a late result is never published', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ content: OK, delayMs: 700_000, ignoreAbort: true });
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await flush();
  env.clock.advance(600_000);
  await flush();
  assert.equal(env.build(r.buildId).status, 'failed');
  assert.equal(env.build(r.buildId).fail_reason, 'timeout');
  assert.equal(env.s.builds.activeBuildId(), null);              // lock released
  env.clock.advance(100_000);
  await env.s.builds.whenIdle();
  const call = env.s.db.get<{ status: string }>('SELECT status FROM model_calls WHERE build_id = ?', r.buildId)!;
  assert.equal(call.status, 'late');
  assert.equal(env.build(r.buildId).status, 'failed');
  assert.equal(env.pending().length, 3);
  assert.deepEqual(env.s.queries.list(), []);
});

test('timeout while the editor hangs until abort', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ hang: true });
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await flush();
  env.clock.advance(600_000);
  await env.s.builds.whenIdle();
  assert.equal(env.build(r.buildId).fail_reason, 'timeout');
  assert.equal(env.s.db.get<{ status: string }>('SELECT status FROM model_calls WHERE build_id = ?', r.buildId)!.status, 'timeout');
  assert.equal(env.pending().length, 3);
});

test('budget refusal: no editor call, build budget_exhausted, delta kept, sync still runs', async (t) => {
  const env = testEngine(t);
  three(env);
  const hold = env.s.budget.reserve('jev', 4.95 * USD);
  assert.ok(hold.ok);
  env.s.budget.settle((hold as { id: number }).id, null, null);  // unknown, stays counted
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.fail_reason, 'budget_exhausted');
  assert.equal(env.editorCalls(), 0);
  assert.equal(env.pending().length, 3);                          // the sync of this build ingested them
  assert.equal(env.s.db.get<{ status: string }>('SELECT status FROM model_calls WHERE build_id = ?', r.buildId)!.status, 'budget_denied');
});

test('policy refusal (price changed): nothing sent, build policy_denied', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.facts.endpoints.data.endpoints[0].pricing.prompt = '0.000000200';
  const r = await env.run() as { buildId: number };
  assert.equal(env.build(r.buildId).fail_reason, 'policy_denied');
  assert.equal(env.editorCalls(), 0);
  assert.equal(env.pending().length, 3);
});

test('oversized input is reported as unprocessed: no call, no truncation, no multi-stage', async (t) => {
  const env = testEngine(t, { config: { editorInputTokenLimit: 100 } });
  three(env);
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.fail_reason, 'input_too_large');
  assert.match(b.fail_detail!, /3 messages stay unprocessed/);
  assert.equal(env.editorCalls(), 0);
  assert.equal(env.pending().length, 3);
  // The full frozen input is kept for diagnosis.
  assert.match(readFileSync(join(env.dir, 'artifacts', 'builds', String(r.buildId), 'user.md'), 'utf8'), /Zpráva #3/);
});

test('instrumentation: failed builds and calls keep their diagnostics; costs add up', async (t) => {
  const env = testEngine(t);
  three(env);
  env.or.push({ httpStatus: 500 });
  await env.run();
  env.or.push({ content: OK });
  await env.run();
  const calls = env.s.diag.calls() as Array<{ status: string; started_at: number; finished_at: number | null }>;
  assert.deepEqual(calls.map((c) => c.status).sort(), ['http_error', 'ok']);
  assert.ok(calls.every((c) => c.finished_at !== null));
  const costs = env.s.diag.costs();
  const editor = costs.find((c) => c.kind === 'editor')!;
  assert.equal(editor.calls, 2);
  assert.equal(editor.settledMicro, 169);                        // billed usage of the ok call; the 500 settles at zero
  const detail = env.s.diag.build(1);
  assert.equal(detail.failReason, 'editor_error');
  assert.equal(detail.calls.length, 1);
  assert.equal(env.s.diag.builds().length, 2);
});
