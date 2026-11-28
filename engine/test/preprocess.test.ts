import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { A, B, at, edition, flush, item, testEngine, type Env } from './harness.ts';

// Korekce po vydání č. 1:
//  A. Before the editor input is frozen the build waits (≤ 120 s within the 600 s deadline) for Jev and segmentation of the
//     snapshot; afterwards the existing fallback applies. The wait and the preprocessing state at freeze are recorded.
//  D. Diagnostic rebuild over the same original messages with today's preprocessing, prompt and profile; the published
//     edition, its diagnostics and the delta stay untouched.

const NEWS = (topic: string) =>
  `ÚVODNÍK\nTento měsíc o ${topic} https://example.org/${topic}/uvod\n\nKRÁTCE\nNový standard zásuvek https://example.org/${topic}/standard\n\nAKCE\nWebinář o zálohování https://example.org/${topic}/webinar`;
const NEWSLETTER = { choices: { message_type: 'Newsletter', multiple_topics: 'Ano' } };
const CUTS = { content: JSON.stringify({ cuts: [3, 5] }) };

function twoNewsletters(env: Env) {
  env.deliver(A, { id: 'n1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Zpravodaj sítí', body: NEWS('sitich') });
  env.deliver(B, { id: 'n2', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Zpravodaj dílny', body: NEWS('dilne') });
}

const OUT = edition({ zajimave: [item('Standard zásuvek', ['#1.2'])], dalsi: [item('Webinář', ['#2.3'])] });
const OUT_WHOLE = edition({ zajimave: [item('Zpravodaj sítí', ['#1'])], dalsi: [item('Zpravodaj dílny', ['#2'])] });

test('build waits for Jev and segmentation of the snapshot, then freezes the segmented input', async (t) => {
  const env = testEngine(t, { preprocess: { build: true } });
  twoNewsletters(env);
  env.jev.push(NEWSLETTER, NEWSLETTER);
  env.or.push(CUTS, CUTS, { content: OUT });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.status, 'published', String(b.fail_detail));
  assert.equal(env.jev.requests.length, 2);
  assert.equal(env.s.db.get<{ n: number }>("SELECT count(*) AS n FROM segmentations WHERE status = 'ok'")!.n, 2);

  const tm = JSON.parse(b.timings_json!);
  assert.equal(typeof tm.preprocessing.waitMs, 'number');
  assert.equal(typeof tm.preprocessing.limitMs, 'number');
  assert.equal(tm.preprocessing.limitMs, 120_000);
  assert.equal(tm.preprocessing.timedOut, false);
  assert.deepEqual(tm.preprocessing.atStart, { messages: 2, jevOk: 0, jevFailed: 0, jevPending: 2, segCandidates: 0, segDone: 0, segPending: 0 });
  assert.deepEqual(tm.preprocessing.atFreeze, { messages: 2, jevOk: 2, jevFailed: 0, jevPending: 0, segCandidates: 2, segDone: 2, segPending: 0 });
  assert.deepEqual(tm.preprocessing.unsettled, []);
  assert.equal(typeof tm.freeze, 'number');
  // The freeze metrics record the preprocessing state the editor actually got.
  assert.equal(tm.metrics.segmented, 2);
  assert.deepEqual(tm.metrics.fallbacks, {});
  assert.ok(existsSync(join(env.dir, 'artifacts', 'builds', String(r.buildId), 'preprocess.json')));
  assert.ok(env.s.seen.some((e) => e.type === 'build' && e.data.id === r.buildId && e.data.phase === 'preprocess'));
  const user = readFileSync(join(env.dir, 'artifacts', 'builds', String(r.buildId), 'user.md'), 'utf8');
  assert.match(user, /## Zpráva #1 \(newsletter rozdělený na 3 úseky\)/);
  assert.match(user, /## Zpráva #2 \(newsletter rozdělený na 3 úseky\)/);
});

test('nothing to wait for: settled snapshot freezes at once without any pass', async (t) => {
  const env = testEngine(t, { preprocess: { build: true } });
  env.deliver(A, { id: 'x', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Ahoj', body: 'Zítra v osm.' });
  await env.s.sync.syncAll();
  env.jev.push({ choices: { message_type: 'Korespondence', multiple_topics: 'Ne' } });
  await env.s.jevWorker.runOnce();
  env.or.push({ content: edition({ dalsi: [item('Schůzka', ['#1'])] }) });
  const r = await env.run() as { buildId: number };
  const tm = JSON.parse(env.build(r.buildId).timings_json!);
  assert.equal(tm.preprocessing.passes, 0);
  assert.equal(tm.preprocessing.waitMs, 0);
  assert.equal(tm.preprocessing.atStart.jevOk, 1);
  assert.deepEqual(tm.metrics.fallbacks, { not_candidate: 1 });
});

test('wait limit 120 s: Jev hangs, the build freezes with the existing fallback and records the timeout', async (t) => {
  const env = testEngine(t, { preprocess: { build: true } });
  env.deliver(A, { id: 'x', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Ahoj', body: 'Zítra v osm.' });
  env.jev.push({ hang: true }, { hang: true }, { hang: true });
  env.or.push({ content: edition({ dalsi: [item('Schůzka', ['#1'])] }) });
  const t0 = env.clock.now();
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await flush();
  env.clock.advance(60_000);       // first Jev task times out (60 s)
  await flush();
  env.clock.advance(60_000);       // the 120 s wait limit
  await flush();
  await env.s.builds.whenIdle();
  const b = env.build(r.buildId);
  assert.equal(b.status, 'published', String(b.fail_detail));
  const tm = JSON.parse(b.timings_json!);
  assert.equal(tm.preprocessing.timedOut, true);
  assert.equal(tm.preprocessing.waitMs, 120_000);
  assert.equal(tm.preprocessing.atFreeze.jevPending, 1);
  assert.deepEqual(tm.preprocessing.unsettled, [1]);
  assert.deepEqual(tm.metrics.fallbacks, { jev_missing: 1 });
  assert.equal(env.editorCalls(), 1);
  assert.ok((b.published_at as number) - t0 < 600_000);
});

test('budget pause: the wait stops at once instead of retrying refused calls for 120 s', async (t) => {
  const env = testEngine(t, { preprocess: { build: true }, config: { capUsd: 0, targetUsd: 0 } });
  env.deliver(A, { id: 'x', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Ahoj', body: 'Zítra v osm.' });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  const tm = JSON.parse(b.timings_json!);
  assert.equal(tm.preprocessing.paused, true);
  assert.equal(tm.preprocessing.timedOut, false);
  assert.equal(tm.preprocessing.passes, 1);
  assert.equal(tm.preprocessing.waitMs, 0);
  assert.equal(env.jev.requests.length, 0);
  assert.equal(b.fail_reason, 'budget_exhausted');           // the editor is refused by the budget as before
});

test('the wait never exceeds the build deadline', async (t) => {
  const env = testEngine(t, { preprocess: { build: true }, config: { buildTimeoutS: 60 } });
  env.deliver(A, { id: 'x', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Ahoj', body: 'Zítra v osm.' });
  env.jev.push({ hang: true });
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await flush();
  env.clock.advance(60_000);
  await flush();
  await env.s.builds.whenIdle();
  const b = env.build(r.buildId);
  assert.equal(b.status, 'failed');
  assert.equal(b.fail_reason, 'timeout');
  assert.equal(env.editorCalls(), 0);
  assert.deepEqual(env.pending(), [`${A}/x`]);              // delta untouched
});

test('rebuild: same original messages, new preprocessing, prompt v3 and profile V4; edition and delta untouched', async (t) => {
  const env = testEngine(t, { preprocess: { diag: true } });
  twoNewsletters(env);
  // Edition 1: frozen before any preprocessing (as in production): both newsletters go whole with jev_missing.
  env.or.push({ content: OUT_WHOLE });
  const r = await env.run() as { buildId: number };
  const id = r.buildId;
  const before = { ...env.build(id) };
  assert.equal(before.status, 'published', String(before.fail_detail));
  assert.deepEqual(JSON.parse(before.timings_json!).metrics.fallbacks, { jev_missing: 2 });
  const states = env.states();
  const view = env.s.queries.view(id);
  const origDir = join(env.dir, 'artifacts', 'builds', String(id));
  const origSystem = readFileSync(join(origDir, 'system.md'), 'utf8');
  const origInput = readFileSync(join(origDir, 'input.json'), 'utf8');

  env.jev.push(NEWSLETTER, NEWSLETTER);
  env.or.push(CUTS, CUTS, { content: OUT });
  const rb = await env.s.diag.rebuild(id);
  assert.equal(rb.status, 'ok');

  const row = env.s.db.get<{ mode: string; status: string; input_sha256: string; config_sha256: string; view_sha256: string; call_id: number;
    artifact_dir: string; timings_json: string }>('SELECT * FROM reruns WHERE id = ?', rb.rerunId)!;
  assert.equal(row.mode, 'rebuild');
  assert.equal(row.status, 'ok');
  assert.ok(row.input_sha256 && row.config_sha256 && row.view_sha256);
  assert.notEqual(row.input_sha256, before.input_sha256);
  const tm = JSON.parse(row.timings_json);
  assert.equal(tm.preprocessing.atStart.jevPending, 2);
  assert.equal(tm.preprocessing.atFreeze.segDone, 2);
  assert.equal(tm.metrics.segmented, 2);
  assert.deepEqual(tm.metrics.fallbacks, {});

  // New prompt and profile in the rebuild, the old ones stay in the original build's artifacts.
  const dir = join(env.dir, 'artifacts', row.artifact_dir);
  const system = readFileSync(join(dir, 'system.md'), 'utf8');
  assert.match(system, /## Hodnocení/);
  assert.match(system, /# Uživatelský profil V4/);
  for (const f of ['snapshot.json', 'prepared.json', 'input.json', 'system.md', 'user.md', 'preprocess.json', 'request.json', 'output.json',
    'validation.json', 'view.json', 'timings.json']) assert.ok(existsSync(join(dir, f)), f);
  const call = env.s.db.get<{ kind: string; rerun_id: number; build_id: number | null }>('SELECT * FROM model_calls WHERE id = ?', row.call_id)!;
  assert.equal(call.kind, 'rerun');
  assert.equal(call.rerun_id, rb.rerunId);
  assert.equal(call.build_id, null);

  // Production edition, its diagnostics and the delta are untouched.
  assert.deepEqual({ ...env.build(id) }, before);
  assert.deepEqual(env.states(), states);
  assert.deepEqual(env.s.queries.view(id), view);
  assert.equal(readFileSync(join(origDir, 'system.md'), 'utf8'), origSystem);
  assert.equal(readFileSync(join(origDir, 'input.json'), 'utf8'), origInput);
  assert.deepEqual(env.s.queries.list().map((e) => e.id), [id]);
  assert.deepEqual(env.s.diag.replay(id).identical, true);
  // The next regular build sees an empty delta.
  const next = await env.run() as { buildId: number };
  assert.equal(env.build(next.buildId).status, 'empty');
  // Diagnostics list the rebuild with its mode and timings.
  const d = env.s.diag.build(id).reruns as Array<{ mode: string; timings: { metrics: unknown } }>;
  assert.deepEqual(d.map((x) => x.mode), ['rebuild']);
  assert.ok(d[0].timings.metrics);
});

test('rebuild refusals: unknown build, build without snapshot; an invalid output is recorded, not published', async (t) => {
  const env = testEngine(t, { preprocess: { diag: true } });
  await assert.rejects(env.s.diag.rebuild(999), (e: { code?: string }) => e.code === 'not_found');
  const empty = await env.run() as { buildId: number };
  await assert.rejects(env.s.diag.rebuild(empty.buildId), (e: { code?: string }) => e.code === 'conflict');

  env.deliver(A, { id: 'x', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Ahoj', body: 'Zítra v osm.' });
  env.or.push({ content: edition({ dalsi: [item('Schůzka', ['#1'])] }) });
  const r = await env.run() as { buildId: number };
  env.jev.push({ choices: { message_type: 'Korespondence', multiple_topics: 'Ne' } });
  env.or.push({ content: edition({ dalsi: [item('Cizí zdroj', ['#7'])] }) });
  const rb = await env.s.diag.rebuild(r.buildId);
  assert.equal(rb.status, 'invalid');
  assert.equal(env.build(r.buildId).status, 'published');
  assert.deepEqual(env.s.queries.list().map((e) => e.id), [r.buildId]);
});
