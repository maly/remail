import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEngineError } from '../src/errors.ts';
import { agentEnv, claudeArgs, parseStream, sessionProjectDir } from '../src/research/agent.ts';
import { assertClean, privateTerms, sanitizeUrl, scrubText } from '../src/research/sanitize.ts';
import { createResearchService, normalizeOutput, type EngineResearchService } from '../src/research/service.ts';
import type { ResearchConfig } from '../src/config.ts';
import { call, freePort } from './fakes/http.ts';
import { FakeResearchAgent, followupOutput } from './fakes/fakeResearchAgent.ts';
import { at, edition, flush, item, testEngine, USD, type Env } from './harness.ts';

// V0.2 "Zjisti víc": research of an editorial item by the isolated agent. The agent is a fake (never the claude CLI,
// never the network); DB, artifacts and the build that publishes the edition are real.

const H = 3_600_000;
const ME = 'jana.kralova@email.example';
const WORK = 'info@pekarna-kralova.example';
const G1 = '18c3f0a9b2d4e5f6';
const G2 = '18c3f0a9b2d4e5f7';
type T = Parameters<typeof testEngine>[0];

const baseConfig = (o: Partial<ResearchConfig> = {}): ResearchConfig => ({
  enabled: true, claudeBin: 'claude', model: 'sonnet', dailyBudgetMicro: 5 * USD, maxRequestMicro: 3 * USD, concurrency: 2,
  timeoutS: 900, claudeConfigDir: null, ...o,
});

function researchOf(env: Env, agent: FakeResearchAgent, o: Partial<ResearchConfig> = {}): EngineResearchService {
  const claudeDir = join(env.dir, 'claude-home');
  return createResearchService({
    db: env.s.db, clock: env.clock, bootId: env.s.bootId, artifacts: env.s.artifacts, events: env.s.events, saved: env.s.saved,
    links: env.s.links, agent, config: baseConfig({ claudeConfigDir: claudeDir, ...o }), editionTtlH: 72, dataDir: env.dir,
    onError: (e) => env.s.errors.push(e),
  });
}

async function published(t: T) {
  const env = testEngine(t, { accounts: [ME, WORK] });
  env.deliver(ME, { id: G1, internalDate: at('2026-11-26T05:00:00Z'), from: 'Ollama <hello@ollama.example>', subject: 'Nový model',
    body: 'Hi Jana,\nInkling 2 Mini běží lokálně https://ollama.example/library/inkling?utm_source=newsletter\nOdhlásit: https://ollama.example/unsubscribe?u=1\nNapište na jana.kralova@email.example' });
  env.deliver(WORK, { id: G2, internalDate: at('2026-11-26T06:00:00Z'), from: 'Lectronz <news@lectronz.example>', subject: 'Vyhledávač',
    body: 'Hledání open-source designů https://search.lectronz.example/' });
  env.or.push({ content: edition({
    zajimave: [
      item('Inkling 2 Mini v Ollamě', ['#1'], { detail: 'Pro váš Mac Mini s Ollamou se hodí.', links: [{ label: 'Model', ref: '[URL1]' }] }),
      item('Lectronz: vyhledávač', ['#2'], { links: [{ label: 'Vyhledávač', ref: '[URL3]' }] }),
    ],
  }) });
  const r = await env.run() as { buildId: number };
  const agent = new FakeResearchAgent();
  const research = researchOf(env, agent);
  assert.equal(await research.checkAvailability(), true);
  t.after(() => research.stop());
  return { env, id: r.buildId, agent, research };
}

const turnsTable = (env: Env) => env.s.db.all<Record<string, unknown>>('SELECT * FROM research_turns ORDER BY id');
const ledger = (env: Env) => env.s.db.all<{ day: string; reserved_micro: number; actual_micro: number | null; status: string }>(
  'SELECT day, reserved_micro, actual_micro, status FROM research_ledger ORDER BY id');

test('start: saves the item, runs the isolated agent once with a sanitized prompt, stores the structured result', async (t) => {
  const { env, id, agent, research } = await published(t);
  const editorLedger = JSON.stringify(env.s.db.all('SELECT * FROM budget_ledger'));
  const first = research.start(id, 'zajimave.0');
  assert.equal(first.status, 'running');                                                   // a free slot starts it at once
  assert.deepEqual(env.s.saved.list().map((s) => s.itemId), ['zajimave.0']);           // zadání §5: research saves the item
  await research.whenIdle();
  assert.equal(agent.calls.length, 1);
  const c = agent.calls[0];
  // Isolation of the experiment: only WebSearch/WebFetch, safe mode, no MCP, no prompts, own system prompt, budget cap.
  for (const flag of ['-p', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--verbose']) assert.ok(c.args.includes(flag), flag);
  assert.equal(c.args[c.args.indexOf('--tools') + 1], 'WebSearch,WebFetch');
  assert.equal(c.args[c.args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(c.args[c.args.indexOf('--max-budget-usd') + 1], '3.00');
  assert.equal(c.args[c.args.indexOf('--model') + 1], 'sonnet');
  assert.ok(!c.args.includes('--resume'));
  assert.ok(c.cwd.endsWith(join('research', 'sandbox', 'r1')));
  // Prompt: title, summary, detail (with its profile note), sanitized content URL, masked source; nothing private.
  assert.match(c.stdin, /\*\*Titulek:\*\* Inkling 2 Mini v Ollamě/);
  assert.match(c.stdin, /Pro váš Mac Mini s Ollamou/);
  assert.match(c.stdin, /<https:\/\/ollama\.example\/library\/inkling>/);                 // utm_source stripped
  assert.doesNotMatch(c.stdin, /utm_source|unsubscribe|gmail|email\.example|@|18c3f0a9|kralova|Jana(?!\])/i);
  assert.match(c.stdin, /Hi \[jméno\],/);
  assert.match(c.stdin, /\[odkaz\]/);                                                    // the unsubscribe link of the excerpt

  const dto = research.get(id, 'zajimave.0');
  assert.equal(dto.status, 'ok');
  assert.equal(dto.canAsk, true);
  assert.equal(dto.saved, true);
  assert.equal(dto.turns.length, 1);
  const turn = dto.turns[0];
  assert.match(turn.text!, /Souhrn R/);
  assert.equal(turn.questions.length, 3);
  assert.equal(turn.caveats, 'Číslo výrobce neověřeno.');
  assert.deepEqual(turn.sources.map((s) => s.url), ['https://vendor.example/news', null]);   // javascript: never becomes a link
  assert.equal(turn.costUsd, 0.4);
  assert.equal(turn.model, 'claude-sonnet-5-5');

  // Diagnostics: duration, model, steps, tools, cost, status, prompt version; the exact input and stream are artifacts.
  const row = turnsTable(env)[0];
  assert.equal(row.prompt_version, 'research.system.v1');
  assert.equal(row.num_turns, 9);
  assert.deepEqual(JSON.parse(String(row.tools_json)), { WebSearch: 1, WebFetch: 2 });
  assert.equal(row.cli_version, '2.1.332');
  assert.equal(env.s.db.get<{ session_id: string }>('SELECT session_id FROM research')!.session_id, 'sess-1');
  const req = JSON.parse(readFileSync(env.s.artifacts.absPath(String(row.request_path)), 'utf8'));
  assert.equal(req.stdin, c.stdin);
  assert.ok(!JSON.stringify(req.argv).includes('Jsi rešeršní agent'), 'system prompt referenced by version and hash');
  assert.ok(existsSync(env.s.artifacts.absPath(String(row.stream_path))));
  const diag = research.diag() as Array<Record<string, unknown>>;
  assert.equal(diag[0].status, 'ok');
  assert.equal(diag[0].costUsd, 0.4);

  // Own budget: settled with the reported cost; the editor's ledger is untouched.
  assert.deepEqual(ledger(env).map((l) => [l.status, l.actual_micro]), [['settled', 400_000]]);
  assert.equal(JSON.stringify(env.s.db.all('SELECT * FROM budget_ledger')), editorLedger);
  assert.deepEqual(env.s.seen.filter((e) => e.type === 'research_changed').map((e) => (e.data as { status: string }).status),
    ['queued', 'running', 'ok']);
});

test('reopening never starts a new research; get and list only read', async (t) => {
  const { env, id, agent, research } = await published(t);
  assert.throws(() => research.get(id, 'zajimave.0'), (e) => isEngineError(e, 'not_found'));
  research.start(id, 'zajimave.0');
  research.start(id, 'zajimave.0');
  await research.whenIdle();
  research.start(id, 'zajimave.0');
  research.get(id, 'zajimave.0');
  await research.whenIdle();
  assert.equal(agent.calls.length, 1);
  assert.equal(turnsTable(env).length, 1);
  assert.deepEqual(research.list().map((x) => [x.itemId, x.status, x.turns]), [['zajimave.0', 'ok', 1]]);
});

test('follow-up: suggested and custom questions resume the session, three new questions, incremental cost, one at a time', async (t) => {
  const { env, id, agent, research } = await published(t);
  agent.push({ totalCostUsd: 0.44 }, { totalCostUsd: 0.88, hold: true }, { totalCostUsd: 1.2, sinceLastCostUsd: 0.3 });
  research.start(id, 'zajimave.0');
  // Before the research is finished there is nothing to continue.
  assert.throws(() => research.ask(id, 'zajimave.0', 'Otázka?', 'custom'), (e) => isEngineError(e, 'busy'));
  await research.whenIdle();
  const q = research.get(id, 'zajimave.0').turns[0].questions[0];
  const asked = research.ask(id, 'zajimave.0', q, 'suggested');
  assert.equal(asked.canAsk, false);
  await flush();
  assert.equal(agent.holding, 1);
  // No concurrent questions in one conversation.
  assert.throws(() => research.ask(id, 'zajimave.0', 'Jiná?', 'custom'), (e) => isEngineError(e, 'busy'));
  assert.equal(research.get(id, 'zajimave.0').status, 'running');
  agent.release();
  await research.whenIdle();
  const c = agent.calls[1];
  assert.equal(c.args[c.args.indexOf('--resume') + 1], 'sess-1');
  assert.ok(c.args.join(' ').includes('"answer"'), 'follow-up schema');
  assert.equal(c.stdin, `Navazující dotaz uživatele: ${q}`);
  // A custom question is scrubbed like everything else that leaves the computer.
  research.ask(id, 'zajimave.0', 'Napiš to na jana.kralova@email.example, Kralova', 'custom');
  await research.whenIdle();
  assert.equal(agent.calls[2].stdin, 'Navazující dotaz uživatele: Napiš to na [e-mail], [jméno]');

  const dto = research.get(id, 'zajimave.0');
  assert.deepEqual(dto.turns.map((x) => [x.kind, x.questionSource, x.status]),
    [['research', null, 'ok'], ['followup', 'suggested', 'ok'], ['followup', 'custom', 'ok']]);
  assert.deepEqual(dto.turns[1].questions, followupOutput().questions);
  assert.equal(dto.turns[1].text, 'Odpověď F.');
  // Incremental, not cumulative: 0.88 − 0.44 (session total difference), then the per-invocation figure 0.3.
  assert.deepEqual(dto.turns.map((x) => x.costUsd), [0.44, 0.44, 0.3]);
  assert.deepEqual(ledger(env).map((l) => l.actual_micro), [440_000, 440_000, 300_000]);
  assert.equal(research.status().budget.committedUsd, 1.18);
});

test('concurrency limit: researches of different items queue; an item never runs twice', async (t) => {
  const { env, id, agent } = await published(t);
  const research = researchOf(env, agent, { concurrency: 1 });
  await research.checkAvailability();
  t.after(() => research.stop());
  agent.push({ hold: true }, {});
  research.start(id, 'zajimave.0');
  research.start(id, 'zajimave.1');
  await flush();
  assert.equal(agent.calls.length, 1);
  assert.deepEqual(research.list().map((x) => x.status).sort(), ['queued', 'running']);
  assert.equal(research.status().active, 2);
  agent.release();
  await research.whenIdle();
  assert.equal(agent.calls.length, 2);
  assert.deepEqual(research.list().map((x) => x.status), ['ok', 'ok']);
});

test('cancel and retry: a cancelled request keeps its reservation counted, a retry supersedes it in the conversation', async (t) => {
  const { env, id, agent, research } = await published(t);
  agent.push({ hold: true });
  research.start(id, 'zajimave.0');
  await flush();
  research.cancel(id, 'zajimave.0');
  await research.whenIdle();
  let dto = research.get(id, 'zajimave.0');
  assert.equal(dto.status, 'cancelled');
  assert.equal(dto.canAsk, false);
  // No cost was reported: the reservation (3 USD) stays counted for today, the editor's budget is not involved.
  assert.deepEqual(ledger(env).map((l) => [l.status, l.reserved_micro]), [['unknown', 3 * USD]]);
  dto = research.retry(id, 'zajimave.0');
  // Only 2 USD are left today: the retry may spend at most that.
  await research.whenIdle();
  assert.equal(agent.calls[1].args[agent.calls[1].args.indexOf('--max-budget-usd') + 1], '2.00');
  dto = research.get(id, 'zajimave.0');
  assert.deepEqual(dto.turns.map((x) => x.status), ['ok']);
  assert.equal(turnsTable(env).length, 2);
  assert.throws(() => research.retry(id, 'zajimave.0'), (e) => isEngineError(e, 'conflict'));
});

test('failures are reported with technical codes and can be retried', async (t) => {
  const { id, agent, research } = await published(t);
  agent.push({ subtype: 'error_max_budget_usd' }, { output: { summary: 'x', sources: [], questions: ['jen jedna'], caveats: '' } },
    { noResult: true, exitCode: 1 }, {});
  research.start(id, 'zajimave.0');
  const codes: Array<string | null> = [];
  for (let i = 0; i < 3; i++) {
    await research.whenIdle();
    const dto = research.get(id, 'zajimave.0');
    codes.push(dto.turns[0].error);
    assert.equal(dto.status, 'failed');
    research.retry(id, 'zajimave.0');
  }
  await research.whenIdle();
  assert.deepEqual(codes, ['error_max_budget_usd', 'invalid_output', 'agent_exit_1']);
  assert.equal(research.get(id, 'zajimave.0').status, 'ok');
});

test('separate daily budget: request cap, exhaustion refuses only research', async (t) => {
  const { env, id, agent } = await published(t);
  const research = researchOf(env, agent, { dailyBudgetMicro: 1.5 * USD, maxRequestMicro: 1 * USD });
  await research.checkAvailability();
  t.after(() => research.stop());
  agent.push({ totalCostUsd: 0.6 }, { totalCostUsd: 0.5 });
  research.start(id, 'zajimave.0');
  await research.whenIdle();
  assert.equal(agent.calls[0].args[agent.calls[0].args.indexOf('--max-budget-usd') + 1], '1.00');
  research.start(id, 'zajimave.1');
  await research.whenIdle();
  assert.equal(agent.calls[1].args[agent.calls[1].args.indexOf('--max-budget-usd') + 1], '0.90');
  // 1.1 of 1.5 USD spent: less than the minimum of one request is left.
  assert.throws(() => research.ask(id, 'zajimave.0', 'Dál?', 'custom'), (e) => isEngineError(e, 'budget_exhausted'));
  assert.equal(research.status().budget.basis, 'api_list_price_equivalent');
  // The next Prague day has a fresh research budget; the editor's budget never saw any of it.
  env.clock.advance(24 * H);
  assert.equal(research.status().budget.committedUsd, 0);
  assert.equal(env.s.budget.today().committedUsd, env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM budget_ledger')!.n ? env.s.budget.today().committedUsd : 0);
  assert.equal(env.s.db.get<{ n: number }>("SELECT count(*) AS n FROM budget_ledger WHERE kind NOT IN ('editor','segmenter','jev','rerun')")!.n, 0);
});

test('restart: finished research stays readable, an interrupted request is marked and can be retried', async (t) => {
  const { env, id, agent, research } = await published(t);
  research.start(id, 'zajimave.1');
  await research.whenIdle();
  agent.push({ hold: true });
  research.start(id, 'zajimave.0');
  await flush();
  assert.equal(agent.holding, 1);
  env.restart();
  const after = researchOf(env, new FakeResearchAgent());
  await after.checkAvailability();
  t.after(() => after.stop());
  assert.equal(after.get(id, 'zajimave.1').status, 'ok');
  const dto = after.get(id, 'zajimave.0');
  assert.equal(dto.status, 'interrupted');
  assert.equal(dto.turns[0].error, 'interrupted');
  assert.deepEqual(ledger(env).map((l) => l.status), ['settled', 'unknown']);
  after.retry(id, 'zajimave.0');
  await after.whenIdle();
  assert.equal(after.get(id, 'zajimave.0').status, 'ok');
});

test('a saved research survives the edition expiry; a kept research of an unsaved item lives as long as the item', async (t) => {
  const { env, id, research } = await published(t);
  research.start(id, 'zajimave.0');
  research.start(id, 'zajimave.1');
  await research.whenIdle();
  env.s.saved.remove(id, 'zajimave.1');                    // removed from the collection, research kept
  assert.equal(research.get(id, 'zajimave.1').saved, false);
  env.clock.advance(72 * H);
  assert.equal(research.get(id, 'zajimave.0').status, 'ok');
  assert.throws(() => research.get(id, 'zajimave.1'), (e) => isEngineError(e, 'expired'));
  assert.deepEqual(research.list().map((x) => x.itemId), ['zajimave.0']);
  // Follow-ups work on a saved item of an expired edition too.
  research.ask(id, 'zajimave.0', 'Dál?', 'custom');
  await research.whenIdle();
  assert.equal(research.get(id, 'zajimave.0').turns.length, 2);
});

test('delete: rows, artifacts, sandbox and the local agent session go; mail, saved item and budget ledger stay', async (t) => {
  const { env, id, agent, research } = await published(t);
  research.start(id, 'zajimave.0');
  await research.whenIdle();
  const sandbox = agent.calls[0].cwd;
  const sessionDir = sessionProjectDir(join(env.dir, 'claude-home'), sandbox);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'sess-1.jsonl'), '{}');
  const other = join(env.dir, 'claude-home', 'projects', 'other-project');
  mkdirSync(other, { recursive: true });
  const messages = JSON.stringify(env.s.db.all('SELECT * FROM messages'));
  assert.ok(existsSync(env.s.artifacts.absPath('research/1')));
  assert.deepEqual(await research.remove(id, 'zajimave.0'), { removed: true });
  assert.equal(existsSync(env.s.artifacts.absPath('research/1')), false);
  assert.equal(existsSync(sandbox), false);
  assert.equal(existsSync(sessionDir), false);
  assert.equal(existsSync(other), true);
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM research_turns')!.n, 0);
  assert.equal(ledger(env).length, 1);                    // spent budget is not freed by deleting
  assert.equal(JSON.stringify(env.s.db.all('SELECT * FROM messages')), messages);
  assert.deepEqual(env.s.saved.list().map((s) => s.itemId), ['zajimave.0']);
  assert.deepEqual(await research.remove(id, 'zajimave.0'), { removed: false });
  // A new research of the same item gets a new sandbox (ids are never reused).
  research.start(id, 'zajimave.0');
  await research.whenIdle();
  assert.ok(agent.calls[1].cwd.endsWith('r2'));
});

test('delete stops a running request first', async (t) => {
  const { env, id, agent, research } = await published(t);
  agent.push({ hold: true });
  research.start(id, 'zajimave.0');
  await flush();
  assert.deepEqual(await research.remove(id, 'zajimave.0'), { removed: true });
  assert.equal(agent.holding, 0);
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM research')!.n, 0);
  assert.equal(existsSync(env.s.artifacts.absPath('research/1')), false);
});

test('unavailable agent or disabled research refuses with 503 and starts nothing', async (t) => {
  const { env, id } = await published(t);
  const agent = new FakeResearchAgent();
  agent.available = false;
  const research = researchOf(env, agent);
  await research.checkAvailability();
  assert.throws(() => research.start(id, 'zajimave.0'), (e) => isEngineError(e, 'unavailable'));
  const disabled = researchOf(env, new FakeResearchAgent(), { enabled: false });
  assert.equal(disabled.status().enabled, false);
  assert.throws(() => disabled.start(id, 'zajimave.0'), (e) => isEngineError(e, 'unavailable'));
  assert.deepEqual(env.s.saved.list(), []);
  assert.equal(agent.calls.length, 0);
});

test('REST: start (202), get, questions, cancel, retry, unsave with research deletion, SSE payload, guards', async (t) => {
  const { env, id, agent, research } = await published(t);
  const { createApiServer } = await import('../src/api/server.ts');
  const { createBootstrapService } = await import('../src/bootstrap/bootstrap.ts');
  const { sseFrame } = await import('../src/api/sse.ts');
  const bootstrap = createBootstrapService({ db: env.s.db, sync: env.s.sync, clock: env.clock, artifacts: env.s.artifacts,
    accounts: () => env.gmail.accounts() });
  const api = createApiServer({ queries: env.s.queries, builds: env.s.builds, feedback: env.s.feedback, saved: env.s.saved, bootstrap,
    diag: env.s.diag, research, events: env.s.events, oauth: null, webDir: null, statusIntervalMs: 60_000 });
  const port = await api.listen(await freePort(), '127.0.0.1');
  t.after(() => api.close());

  assert.equal((await call(port, 'GET', `/api/research/${id}/zajimave.0`)).status, 404);
  const foreign = await call(port, 'POST', `/api/research/${id}/zajimave.0`, { headers: { origin: 'http://evil.test' } });
  assert.equal(foreign.status, 403);
  const started = await call(port, 'POST', `/api/research/${id}/zajimave.0`);
  assert.equal(started.status, 202, started.text);
  await research.whenIdle();
  const got = await call(port, 'GET', `/api/research/${id}/zajimave.0`);
  assert.equal(got.json.status, 'ok');
  assert.equal((await call(port, 'POST', `/api/research/${id}/zajimave.0/questions`, { body: { question: 'Dál?', source: 'bogus' } })).status, 400);
  agent.push({ hold: true });
  assert.equal((await call(port, 'POST', `/api/research/${id}/zajimave.0/questions`, { body: { question: 'Dál?', source: 'custom' } })).status, 202);
  await flush();
  const busy = await call(port, 'POST', `/api/research/${id}/zajimave.0/questions`, { body: { question: 'Ještě?', source: 'custom' } });
  assert.equal(busy.json.code, 'busy');
  await call(port, 'POST', `/api/research/${id}/zajimave.0/cancel`);
  await research.whenIdle();
  assert.equal((await call(port, 'POST', `/api/research/${id}/zajimave.0/retry`)).status, 202);
  await research.whenIdle();
  assert.deepEqual((await call(port, 'GET', '/api/research')).json.map((x: { status: string }) => x.status), ['ok']);
  assert.equal((await call(port, 'GET', '/api/diag/research')).json.length, 3);

  assert.equal((await call(port, 'DELETE', `/api/saved/${id}/zajimave.0?research=bogus`)).status, 400);
  const del = await call(port, 'DELETE', `/api/saved/${id}/zajimave.0?research=delete`);
  assert.deepEqual(del.json, { removed: true, researchRemoved: true });
  assert.equal((await call(port, 'GET', `/api/research/${id}/zajimave.0`)).status, 404);

  assert.equal(sseFrame({ type: 'research_changed', data: { editionId: id, itemId: 'zajimave.0', status: 'running' } }),
    `event: research_changed\ndata: {"editionId":${id},"itemId":"zajimave.0","status":"running"}\n\n`);
  assert.equal(sseFrame({ type: 'research_changed', data: { editionId: id, itemId: 'Text', status: 'ok' } }), null);
});

// ── pure parts ──

test('agent environment: never the engine keys, never an API key that would replace the OAuth login', () => {
  const env = agentEnv({ PATH: '/bin', Path: 'C:\\x', USERPROFILE: 'C:\\Users\\x', APPDATA: 'a', OPENROUTER_API_KEY: 'k1',
    TYPESAFE_API_KEY: 'k2', GOOGLE_CLIENT_SECRET: 'k3', ANTHROPIC_API_KEY: 'k4', ENGINE_DATA_DIR: 'd', CLAUDE_CONFIG_DIR: 'c' });
  assert.deepEqual(Object.keys(env).sort(), ['APPDATA', 'CLAUDE_CONFIG_DIR', 'PATH', 'Path', 'USERPROFILE']);
});

test('session dir of a sandbox follows Claude Code naming', () => {
  assert.equal(sessionProjectDir('C:\\Users\\x\\.claude', 'D:\\servers\\tools\\remail\\experiments\\zjisti-vic\\runs\\r1\\sandbox\\38'),
    join('C:\\Users\\x\\.claude', 'projects', 'D--servers-tools-remail-experiments-zjisti-vic-runs-r1-sandbox-38'));
});

test('claude args: follow-up schema has three questions; resume only for follow-ups', () => {
  const f = claudeArgs({ model: 'sonnet', maxBudgetUsd: 2.5, kind: 'followup', resume: 'abc' });
  const schema = JSON.parse(f[f.indexOf('--json-schema') + 1]);
  assert.deepEqual(schema.required, ['answer', 'sources', 'questions', 'caveats']);
  assert.equal(schema.properties.questions.minItems, 3);
  assert.equal(f[f.indexOf('--resume') + 1], 'abc');
  assert.equal(f[f.indexOf('--max-budget-usd') + 1], '2.50');
});

test('stream parsing: session, model, tools, cumulative and per-invocation cost', () => {
  const lines = [
    { type: 'system', subtype: 'init', session_id: 's', model: 'claude-sonnet-5-5', claude_code_version: '2.1.332' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch' }, { type: 'text' }] } },
    { type: 'result', subtype: 'success', session_id: 's', total_cost_usd: 0.88, num_turns: 7,
      model_usage_since_last_result: { a: { costUSD: 0.4 }, b: { costUSD: 0.03 } }, modelUsage: { a: {}, b: {} }, structured_output: { x: 1 } },
  ].map((x) => JSON.stringify(x)).join('\n') + '\nnot json\n';
  const p = parseStream(lines);
  assert.equal(p.sessionId, 's');
  assert.equal(p.model, 'claude-sonnet-5-5');
  assert.deepEqual(p.tools, { WebSearch: 1 });
  assert.equal(p.result?.totalCostUsd, 0.88);
  assert.equal(Math.round(p.result!.sinceLastCostUsd! * 100), 43);
  assert.equal(normalizeOutput('research', { summary: 's', sources: [], questions: ['a', 'b'], caveats: '' }), null);
});

// Taken over from experiments/zjisti-vic/sanitize.test.mjs (verified rules).
test('sanitizeUrl keeps public content URLs and strips tracking parameters', () => {
  assert.deepEqual(sanitizeUrl('https://prismml.com/news/bonsai-2-5-27b?utm_source=tldrai'), { ok: true, url: 'https://prismml.com/news/bonsai-2-5-27b' });
  assert.equal(sanitizeUrl('https://ollama.com/library/inkling-2-mini').ok, true);
  assert.equal(sanitizeUrl('https://news.ycombinator.com/item?id=4242').ok, true);
});

test('sanitizeUrl rejects click trackers, unsubscribe and manage links, personal tokens, e-mail in query', () => {
  const reason = (u: string) => { const r = sanitizeUrl(u); return r.ok ? 'ok' : r.reason; };
  assert.equal(reason('https://email.mg.thinkingmachines.ai/c/eJxszztuxSAQheHVQIcFg3m4oEjjffAY2yMDiWxyo7v7yFWatEd'), 'tracker_host');
  assert.equal(reason('https://example.com/unsubscribe?u=1'), 'private_path');
  assert.equal(reason('https://mail.google.com/mail/#all/1a21'), 'private_service');
  assert.equal(reason('https://daily.dev/em/t/c?r=%2F&link_id=eyJlbWFpbF9pZCI6IlJMbkNDUVVBQWFJUkpvU3pNNTBi'), 'token_in_query');
  assert.equal(reason('https://example.com/a/9f8e7d6c5b4a39281706f5e4d3c2b1a0'), 'token_in_path');
  assert.notEqual(reason('https://tldr.tech/ai/manage?email=someone%40example.cz'), 'ok');
  assert.equal(reason('https://example.com/x?email=someone%40example.cz'), 'email_in_query');
  assert.notEqual(reason('https://refer.tldr.tech/e9651454/2'), 'ok');
  assert.equal(reason('javascript:alert(1)'), 'scheme');
  assert.equal(reason('http://127.0.0.1:3100/api/status'), 'ip_or_local');
});

test('scrubText and assertClean', () => {
  const terms = privateTerms(['jan.novak@email.example', 'info@novakovi.example'], ['Novák']);
  const out = scrubText('Hi Jan,\nwrite to jan.novak@email.example or Novák. Dear Novakovi team!\nUnrelated Novakovice stays.', terms);
  assert.match(out, /^Hi \[jméno\],/);
  assert.ok(!out.includes('jan.novak@email.example'));
  assert.match(out, /Novakovice stays/);
  assert.doesNotThrow(() => assertClean(out, terms));
  assert.throws(() => assertClean('see Novák', terms), /not clean/);
  assert.throws(() => assertClean('see https://mail.google.com/x', terms), /not clean/);
  assert.throws(() => assertClean('link https://x.cz/?e=someone%40example.cz', []), /not clean/);
  assert.throws(() => assertClean('id 18c3f0a9b2d4e5f6', [], ['18c3f0a9b2d4e5f6']), /forbidden_identifier/);
});

test('review fixes: URLs keep generic mailbox tokens, kept research sweep, no fetch of local services', async (t) => {
  const { env, id, research } = await published(t);
  // A public URL may contain a token of a mailbox address ("kralova" here) without failing the privacy guard.
  const terms = privateTerms([ME]);
  assert.doesNotThrow(() => assertClean('- Web: <https://kralova.example.com/news>', terms));
  assert.throws(() => assertClean('Kralova píše', terms), /private_term/);
  research.start(id, 'zajimave.1');
  await research.whenIdle();
  // Kept research of an unsaved item disappears with the item (sweep), saved ones stay.
  research.start(id, 'zajimave.0');
  await research.whenIdle();
  env.s.saved.remove(id, 'zajimave.1');
  assert.equal(research.sweep(), 0);                       // edition still visible
  env.clock.advance(72 * H);
  assert.equal(research.sweep(), 1);
  assert.equal(existsSync(env.s.artifacts.absPath('research/1')), false);
  assert.equal(research.get(id, 'zajimave.0').status, 'ok');
  const args = claudeArgs({ model: 'sonnet', maxBudgetUsd: 1, kind: 'research', resume: null });
  const denied = args[args.indexOf('--disallowedTools') + 1];
  for (const d of ['WebFetch(domain:localhost)', 'WebFetch(domain:127.0.0.1)', 'WebFetch(domain:192.168.*)']) assert.ok(denied.includes(d), d);
});

test('a cancel before the agent produced anything costs nothing', async (t) => {
  const { env, id, agent, research } = await published(t);
  agent.run = async (r) => {
    agent.calls.push(r);
    await new Promise<void>((res) => r.signal.addEventListener('abort', () => res(), { once: true }));
    return { exitCode: null, spawnError: null, timedOut: false, aborted: true, stderrTail: '' };
  };
  research.start(id, 'zajimave.0');
  await flush();
  research.cancel(id, 'zajimave.0');
  await research.whenIdle();
  assert.deepEqual(ledger(env).map((l) => [l.status, l.actual_micro]), [['settled', 0]]);
});

test('open reservations of running requests make the next request wait in the queue, not fail (live run 26. 11.)', async (t) => {
  const { env, id, agent } = await published(t);
  const research = researchOf(env, agent, { dailyBudgetMicro: 3.2 * USD, maxRequestMicro: 3 * USD, concurrency: 2 });
  await research.checkAvailability();
  t.after(() => research.stop());
  agent.push({ hold: true, totalCostUsd: 0.4 }, { totalCostUsd: 0.5 });
  research.start(id, 'zajimave.0');                       // reserves 3.00 of 3.20
  const second = research.start(id, 'zajimave.1');        // accepted: nothing is spent yet
  await flush();
  assert.equal(second.status, 'queued');
  assert.equal(agent.calls.length, 1);
  agent.release();
  await research.whenIdle();
  assert.equal(agent.calls.length, 2);
  assert.equal(agent.calls[1].args[agent.calls[1].args.indexOf('--max-budget-usd') + 1], '2.80');
  assert.deepEqual(research.list().map((x) => x.status), ['ok', 'ok']);
  assert.deepEqual(ledger(env).map((l) => l.actual_micro), [400_000, 500_000]);
});
