import test from 'node:test';
import assert from 'node:assert/strict';
import { isEngineError } from '../src/errors.ts';
import { ASSEMBLERS, viewTerms } from '../src/edition/assemble.ts';
import { createExplanationService, normalizeAnswer, type EngineExplanationService } from '../src/explain/service.ts';
import { EXPLAIN_PROMPT_SHA256, EXPLAIN_SYSTEM_PROMPT, explainUser } from '../src/explain/input.ts';
import { FROZEN_MODELS } from '../src/config.ts';
import { sha256 } from '../src/artifacts.ts';
import type { OrRequestBody } from '../src/types.ts';
import { call, freePort } from './fakes/http.ts';
import { at, edition, flush, item, testEngine, USD, type Env } from './harness.ts';

// V0.2 "Vysvětli": terms proposed by the editor (schema v3, assembler v3) and explanations generated on the reader's click
// through the engine's runner, policy and budget. OpenRouter is the scripted fake; DB, artifacts and the build are real.

const H = 3_600_000;
const ME = 'jana.kralova@email.example';
const G1 = '18c3f0a9b2d4e5f6';
type T = Parameters<typeof testEngine>[0];

const reply = (answer: string, needs = false) => ({ content: JSON.stringify({ answer, needs_current_info: needs }) });

function explainOf(env: Env, o: { concurrency?: number } = {}): EngineExplanationService {
  return createExplanationService({
    db: env.s.db, clock: env.clock, bootId: env.s.bootId, artifacts: env.s.artifacts, runner: env.s.runner, pipeline: env.pipeline,
    model: FROZEN_MODELS.explainer, editionTtlH: 72, onError: (e) => env.s.errors.push(e), ...o,
  });
}

async function published(t: T, terms: string[] | null = ['Raycast', 'Browser Use', 'AI agent']) {
  const env = testEngine(t, { accounts: [ME] });
  env.deliver(ME, { id: G1, internalDate: at('2026-11-26T05:00:00Z'), from: 'Raycast <news@raycast.example>', subject: 'Novinky v Raycastu',
    body: 'Raycast přidal Browser Use: AI může otevírat stránky, klikat a vyplňovat formuláře. Zveřejňování a nákupy vyžadují schválení.\nVíce na https://raycast.example/changelog?utm_source=mail' });
  env.or.push({ content: edition({
    zajimave: [item('Raycast přidal Browser Use pro AI agenta', ['#1'], {
      summary: 'Raycast přidal Browser Use: AI může otevírat stránky, klikat a vyplňovat formuláře. Zveřejňování a nákupy vyžadují schválení.',
      links: [{ label: 'Poznámky k vydání', ref: '[URL1]' }], ...(terms ? { terms } : {}) })],
  }) });
  const r = await env.run() as { buildId: number };
  const explain = explainOf(env);
  t.after(() => explain.stop());
  return { env, id: r.buildId, explain };
}

const explainBodies = (env: Env): OrRequestBody[] =>
  env.or.bodies.filter((b) => (b.response_format as { json_schema?: { name?: string } }).json_schema?.name === 'explanation');
const rejects = async (p: () => unknown, code: string) => {
  try {
    await p();
  } catch (e) {
    assert.ok(isEngineError(e), String(e));
    assert.equal((e as { code: string }).code, code);
    return;
  }
  assert.fail(`expected ${code}`);
};

test('the editor gets schema v3 and prompt v5; the edition carries the cleaned terms (assembler v3)', async (t) => {
  const { env, id } = await published(t, [' Raycast ', 'raycast', 'Browser  Use', 'AI agent', 'viz [URL1]', '', 'MCP', 'Spotlight', 'macOS']);
  const editor = env.or.bodies.find((b) => (b.response_format as { json_schema?: { name?: string } }).json_schema?.name === 'edition')!;
  const schema = (editor.response_format as { json_schema: { schema: any } }).json_schema.schema;
  assert.deepEqual(schema.properties.rubriky.properties.zajimave.items.required, ['title', 'summary', 'detail', 'sources', 'links', 'terms']);
  assert.match(editor.messages[0].content, /## Pojmy k vysvětlení/);
  const view = env.s.queries.view(id);
  assert.equal(view.assemblerVersion, 3);
  // Trimmed, collapsed, duplicates and link-bearing terms left out, at most five in the editor's order.
  assert.deepEqual(view.sections.find((s) => s.key === 'zajimave')!.items[0].terms, ['Raycast', 'Browser Use', 'AI agent', 'MCP', 'Spotlight']);
  // Replay of the published edition is identical (assembler v3 registered).
  assert.equal(env.s.diag.replay(id).identical, true);
});

test('an editor output without terms stays valid; its items have no terms; editions of assembler v2 carry none at all', async (t) => {
  const { env, id } = await published(t, null);
  const it = env.s.queries.view(id).sections.find((s) => s.key === 'zajimave')!.items[0];
  assert.deepEqual(it.terms, []);
  assert.deepEqual(viewTerms(undefined), []);
  const v2 = ASSEMBLERS[2]({ rubriky: { stalo_se: [], potrebuje: [], zajimave: [{ title: 'T', summary: 'S', detail: '', sources: ['#1'], links: [], terms: ['X'] }], dalsi: [] } },
    { formatVersion: 2, prepVersion: 2, promptSha256: '', schemaSha256: '', profileSha256: '', segConfigSha256: '', links: {},
      refs: [{ n: 1, seq: 1, account: ME, gmailId: G1, internalDate: 0, from: 'f', subject: 's', contentStatus: 'ok', snippets: null, fallback: null }] },
    { buildId: 1, publishedAt: 0, label: 'l', trigger: 'adhoc', messageCount: 1, accounts: [ME], incompleteAccounts: [], unavailableCount: 0 });
  assert.equal('terms' in v2.sections[2].items[0], false);
});

test('a term: one call through the runner (kind explain, shared budget), masked input, stored answer, item not saved', async (t) => {
  const { env, id, explain } = await published(t);
  env.or.push(reply('Raycast je spouštěč aplikací a příkazů pro macOS, podobný Spotlightu, rozšiřitelný o pluginy. V položce jde o to, že jeho AI nově umí ovládat prohlížeč.'));
  const d = await explain.explain(id, 'zajimave.0', 'term', 'raycast');
  assert.equal(d.status, 'ok');
  assert.equal(d.subject, 'Raycast');                                      // the term exactly as the item lists it
  assert.equal(d.basis, 'model_knowledge');
  assert.equal(d.needsCurrentInfo, false);
  assert.match(d.answer!, /spouštěč aplikací/);

  const bodies = explainBodies(env);
  assert.equal(bodies.length, 1);
  const b = bodies[0];
  assert.equal(b.model, FROZEN_MODELS.explainer.model);
  assert.equal(b.model, 'deepseek/deepseek-v4-pro-0813');
  assert.equal(b.reasoning.effort, 'low');
  assert.equal(b.max_tokens, 16000);
  assert.deepEqual(b.provider, { only: ['deepinfra/fp8/priority'], allow_fallbacks: false, require_parameters: true, data_collection: 'deny', zdr: true });
  assert.equal(b.messages[0].content, EXPLAIN_SYSTEM_PROMPT);
  assert.equal(sha256(b.messages[0].content), EXPLAIN_PROMPT_SHA256);
  const user = b.messages[1].content;
  assert.match(user, /Titulek: Raycast přidal Browser Use pro AI agenta/);
  assert.match(user, /Shrnutí: Raycast přidal Browser Use/);
  assert.match(user, /AI může otevírat stránky, klikat a vyplňovat formuláře/);   // source text of the message
  assert.match(user, /Vysvětli pojem: „Raycast“/);
  assert.match(user, /Více na \[URL\]/);
  for (const bad of [/https?:\/\//, /\[URL[0-9]+\]/, /utm_source/, new RegExp(ME), new RegExp(G1), /news@raycast\.example/]) assert.doesNotMatch(user, bad);

  const calls = env.s.db.all<{ kind: string; status: string; build_id: number | null }>("SELECT kind, status, build_id FROM model_calls WHERE kind = 'explain'");
  assert.deepEqual(calls.map((c) => ({ ...c })), [{ kind: 'explain', status: 'ok', build_id: null }]);
  assert.equal(env.s.db.get<{ n: number }>("SELECT count(*) AS n FROM budget_ledger WHERE kind = 'explain' AND status = 'settled'")!.n, 1);
  assert.deepEqual(env.s.saved.list(), []);                                // zadání §5: no automatic save

  // Reopening (any case or spacing) answers from storage: no further call.
  const again = await explain.explain(id, 'zajimave.0', 'term', '  RAYCAST ');
  assert.deepEqual(again, d);
  assert.equal(explainBodies(env).length, 1);
  assert.deepEqual(explain.list(id, 'zajimave.0'), [d]);
});

test('concurrent requests for the same subject share one call; the concurrency limit answers busy', async (t) => {
  const { env, id, explain } = await published(t);
  env.or.push({ ...reply('Browser Use je schopnost AI ovládat webový prohlížeč.'), delayMs: 1000 });
  const p1 = explain.explain(id, 'zajimave.0', 'term', 'Browser Use');
  const p2 = explain.explain(id, 'zajimave.0', 'term', 'browser use');
  assert.equal(explain.list(id, 'zajimave.0')[0].status, 'running');
  await flush();
  env.clock.advance(1000);
  const [a, b] = await Promise.all([p1, p2]);
  assert.deepEqual(a, b);
  assert.equal(explainBodies(env).length, 1);

  const one = explainOf(env, { concurrency: 1 });
  t.after(() => one.stop());
  env.or.push({ ...reply('AI agent je program, který samostatně plní úkoly.'), delayMs: 1000 });
  const p3 = one.explain(id, 'zajimave.0', 'term', 'AI agent');
  await rejects(() => one.explain(id, 'zajimave.0', 'question', 'Je to zdarma?'), 'busy');
  await flush();
  env.clock.advance(1000);
  assert.equal((await p3).status, 'ok');
});

test('own question: free text through TextPipeline, also for items without terms; needs_current_info is kept', async (t) => {
  const { env, id, explain } = await published(t, null);
  env.or.push(reply('Spotlight je vestavěné vyhledávání macOS; Raycast je rozšiřitelná náhrada. Aktuální rozsah funkcí ověřte u výrobce.', true));
  const d = await explain.explain(id, 'zajimave.0', 'question', 'Jaký je rozdíl mezi Raycastem a Spotlightem? Viz https://example.com/x?token=abc');
  assert.equal(d.status, 'ok');
  assert.equal(d.kind, 'question');
  assert.equal(d.needsCurrentInfo, true);
  assert.equal(d.subject, 'Jaký je rozdíl mezi Raycastem a Spotlightem? Viz [URL]');
  const user = explainBodies(env)[0].messages[1].content;
  assert.match(user, /Otázka čtenáře: Jaký je rozdíl mezi Raycastem a Spotlightem\? Viz \[URL\]/);
  assert.doesNotMatch(user, /example\.com|token=abc/);

  await rejects(() => explain.explain(id, 'zajimave.0', 'term', 'Raycast'), 'bad_request');            // not a term of the item
  await rejects(() => explain.explain(id, 'zajimave.0', 'question', '   '), 'bad_request');
  await rejects(() => explain.explain(id, 'zajimave.0', 'question', 'x'.repeat(1001)), 'bad_request');
  await rejects(() => explain.explain(id, 'zajimave.0', 'other' as 'term', 'x'), 'bad_request');
  await rejects(() => explain.explain(id, 'zajimave.9', 'question', 'x'), 'not_found');
  assert.equal(explainBodies(env).length, 1);
});

test('failures are stored without an answer and generated again on the next request (same row)', async (t) => {
  const { env, id, explain } = await published(t);
  // Budget: the day is spent → nothing is sent.
  env.s.db.run("INSERT INTO budget_ledger (day, kind, reserved_micro, actual_micro, status, cost_source, boot_id, created_at) VALUES ('2026-11-26', 'editor', 5000000, 5000000, 'settled', 'billed', 'x', 0)");
  const denied = await explain.explain(id, 'zajimave.0', 'term', 'Raycast');
  assert.equal(denied.status, 'failed');
  assert.equal(denied.error, 'budget_exhausted');
  assert.equal(denied.answer, null);
  assert.equal(explainBodies(env).length, 0);
  env.s.db.run("DELETE FROM budget_ledger WHERE boot_id = 'x'");

  env.or.push({ content: '{"answer":""' });                                // not JSON
  const invalid = await explain.explain(id, 'zajimave.0', 'term', 'Raycast');
  assert.equal(invalid.error, 'invalid_output');
  env.or.push({ content: JSON.stringify({ answer: '  ', needs_current_info: false }) });
  assert.equal((await explain.explain(id, 'zajimave.0', 'term', 'Raycast')).error, 'invalid_output');

  env.or.push(reply('Raycast je spouštěč pro macOS.'));
  const ok = await explain.explain(id, 'zajimave.0', 'term', 'Raycast');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.id, denied.id);
  assert.equal(ok.error, null);
  assert.equal(explain.list(id, 'zajimave.0').length, 1);
  assert.equal(normalizeAnswer({ answer: 'a', needs_current_info: 'no' }), null);
});

test('lifetime follows the item: expired edition closes and the sweep removes them, a saved item keeps them', async (t) => {
  const { env, id, explain } = await published(t);
  env.or.push(reply('Raycast je spouštěč.'), reply('Browser Use je ovládání prohlížeče.'));
  await explain.explain(id, 'zajimave.0', 'term', 'Raycast');
  await explain.explain(id, 'zajimave.0', 'term', 'Browser Use');
  assert.equal(explain.sweep(), 0);
  env.clock.advance(72 * H);
  await rejects(() => explain.list(id, 'zajimave.0'), 'expired');
  await rejects(() => explain.explain(id, 'zajimave.0', 'term', 'Raycast'), 'expired');
  assert.equal(explain.sweep(), 2);
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM explanations')!.n, 0);
});

test('a saved item keeps its explanations after the edition expired', async (t) => {
  const { env, id, explain } = await published(t);
  env.or.push(reply('Raycast je spouštěč.'));
  await explain.explain(id, 'zajimave.0', 'term', 'Raycast');
  env.s.saved.save(id, 'zajimave.0');
  env.clock.advance(100 * H);
  assert.equal(explain.sweep(), 0);
  assert.equal(explain.list(id, 'zajimave.0')[0].answer, 'Raycast je spouštěč.');
  assert.equal((await explain.explain(id, 'zajimave.0', 'term', 'Raycast')).status, 'ok');
  assert.equal(explainBodies(env).length, 1);
});

test('restart: an explanation left running by an earlier process is failed (interrupted) and can be requested again', async (t) => {
  const { env, id, explain } = await published(t);
  env.or.push({ ...reply('nikdy'), hang: true });
  void explain.explain(id, 'zajimave.0', 'term', 'Raycast').catch(() => {});
  await flush();
  assert.equal(explain.list(id, 'zajimave.0')[0].status, 'running');
  env.restart();
  const after = explainOf(env);
  t.after(() => after.stop());
  const row = after.list(id, 'zajimave.0')[0];
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'interrupted');
  env.or.script.length = 0;
  env.or.push(reply('Raycast je spouštěč.'));
  assert.equal((await after.explain(id, 'zajimave.0', 'term', 'Raycast')).status, 'ok');
});

test('the user message keeps the source text within its limits and survives a missing prepared artifact', () => {
  const it = { id: 'dalsi.0', section: 'dalsi' as const, title: [{ t: 'text' as const, v: 'T ```x' }],
    summary: [{ t: 'text' as const, v: 'S ' }, { t: 'link' as const, ref: 'URL3', label: '', href: 'https://secret.example/' }],
    detail: [], links: [], terms: [],
    sources: [{ ref: '#1.2', n: 1, k: 2, account: ME, gmailId: G1, receivedAt: 0, from: 'A <a@b.example>', subject: 's', gmailUrl: 'g' },
      { ref: '#1', n: 1, k: null, account: ME, gmailId: G1, receivedAt: 0, from: 'A', subject: 's', gmailUrl: 'g' }] };
  const prepared = { 1: { from: 'Sender <s@x.example>', subject: 'Předmět [URL4]', body: `${'a'.repeat(10)}BBB${'c'.repeat(20_000)}`,
    snippets: [{ k: 1, start: 0, end: 10 }, { k: 2, start: 10, end: 13 }] } };
  const { user, sources } = explainUser({ item: it, prepared, kind: 'question', subject: 'Proč?' });
  assert.equal(sources, 1);                                               // the segment wins over the whole message
  assert.match(user, /```text\nBBB\n```/);
  assert.match(user, /Shrnutí: S \[URL\]/);
  assert.match(user, /Titulek: T '''x/);
  assert.match(user, /## Sender – Předmět \[URL\]/);
  assert.doesNotMatch(user, /secret\.example|s@x\.example|a@b\.example/);
  const none = explainUser({ item: it, prepared: null, kind: 'term', subject: 'X' });
  assert.equal(none.sources, 0);
  assert.match(none.user, /zdrojový text není k dispozici/);
});

test('REST: GET lists, POST explains (stored answer without a call), guards and validation', async (t) => {
  const { env, id, explain } = await published(t);
  const { createApiServer } = await import('../src/api/server.ts');
  const { createBootstrapService } = await import('../src/bootstrap/bootstrap.ts');
  const bootstrap = createBootstrapService({ db: env.s.db, sync: env.s.sync, clock: env.clock, artifacts: env.s.artifacts,
    accounts: () => env.gmail.accounts() });
  const api = createApiServer({ queries: env.s.queries, builds: env.s.builds, feedback: env.s.feedback, saved: env.s.saved, bootstrap,
    diag: env.s.diag, events: env.s.events, oauth: null, webDir: null, statusIntervalMs: 60_000, explain });
  const port = await api.listen(await freePort(), '127.0.0.1');
  t.after(() => api.close());

  assert.deepEqual((await call(port, 'GET', `/api/explain/${id}/zajimave.0`)).json, []);
  env.or.push(reply('Raycast je spouštěč pro macOS.'));
  const post = await call(port, 'POST', `/api/explain/${id}/zajimave.0`, { body: { kind: 'term', subject: 'Raycast' } });
  assert.equal(post.status, 200, post.text);
  assert.equal(post.json.answer, 'Raycast je spouštěč pro macOS.');
  assert.equal(post.json.basis, 'model_knowledge');
  const again = await call(port, 'POST', `/api/explain/${id}/zajimave.0`, { body: { kind: 'term', subject: 'Raycast' } });
  assert.deepEqual(again.json, post.json);
  assert.equal(explainBodies(env).length, 1);
  assert.equal((await call(port, 'GET', `/api/explain/${id}/zajimave.0`)).json.length, 1);

  const foreign = await call(port, 'POST', `/api/explain/${id}/zajimave.0`, { body: { kind: 'term', subject: 'Raycast' }, headers: { origin: 'http://evil.test' } });
  assert.equal(foreign.status, 403);
  for (const b of [{ kind: 'x', subject: 'a' }, { kind: 'term' }, { kind: 'question', subject: 'a', extra: 1 }, { kind: 'term', subject: 'Neznámý' }]) {
    const r = await call(port, 'POST', `/api/explain/${id}/zajimave.0`, { body: b });
    assert.equal(r.status, 400, JSON.stringify(b));
  }
  assert.equal((await call(port, 'GET', `/api/explain/${id}/nic`)).status, 404);
  assert.equal(explainBodies(env).length, 1);
  assert.deepEqual(env.s.saved.list(), []);
  assert.equal(USD, 1_000_000);
});
