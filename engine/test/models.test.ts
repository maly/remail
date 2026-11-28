import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FROZEN_MODELS, OPENROUTER_PROVIDER } from '../src/config.ts';
import { jevRequest } from '../src/models/jev.ts';
import { createOpenRouter, createSseParser, toOrUsage } from '../src/models/openrouter.ts';
import { orActualMicro, orEstimateMicro } from '../src/models/pricing.ts';
import type { CallCtx, OrRequestBody } from '../src/types.ts';
import { FakeClock } from './fakes/fakeClock.ts';
import { calls, flush, holdBudget, ledger, modelEnv, USD } from './fakes/modelEnv.ts';

const EDITOR = FROZEN_MODELS.editor;

function editorBody(over: Partial<OrRequestBody> = {}): OrRequestBody {
  return {
    model: EDITOR.model, max_tokens: EDITOR.maxTokens, stream: true, reasoning: { effort: 'high' },
    provider: { ...OPENROUTER_PROVIDER, only: [EDITOR.endpoint] },
    response_format: { type: 'json_schema', json_schema: { name: 'edition', strict: true, schema: { type: 'object' } } },
    usage: { include: true },
    messages: [{ role: 'system', content: 'Jsi redaktor.' }, { role: 'user', content: '# Podklady: 1 zpráv\n[URL1] [KÓD]' }],
    ...over,
  };
}

const ctx = (o: Partial<CallCtx> = {}): CallCtx => ({ signal: new AbortController().signal, artifactDir: 'calls/{call}', ...o });
const timeoutCtrl = () => new AbortController();
const timeoutReason = () => new DOMException('timeout', 'TimeoutError');

test('policy: a body without the approved routing is refused before anything is sent or reserved', async (t) => {
  const env = modelEnv(t);
  const bad: Array<[string, Partial<OrRequestBody>]> = [
    ['fallbacks', { provider: { ...OPENROUTER_PROVIDER, only: [EDITOR.endpoint], allow_fallbacks: true } }],
    ['no zdr', { provider: { ...OPENROUTER_PROVIDER, only: [EDITOR.endpoint], zdr: false } }],
    ['data collection', { provider: { ...OPENROUTER_PROVIDER, only: [EDITOR.endpoint], data_collection: 'allow' } }],
    ['other endpoint', { provider: { ...OPENROUTER_PROVIDER, only: ['deepinfra/fp8'] } }],
    ['no require_parameters', { provider: { ...OPENROUTER_PROVIDER, only: [EDITOR.endpoint], require_parameters: false } }],
    ['other model', { model: 'openai/gpt-x' }],
    ['tools', { tools: [] } as unknown as Partial<OrRequestBody>],
  ];
  for (const [, over] of bad) {
    const out = await env.runner.runOpenRouter('editor', editorBody(over), ctx());
    assert.equal(out.status, 'policy_denied');
    assert.equal(out.output, null);
  }
  assert.equal(env.or.completeCalls, 0, 'nothing sent');
  assert.equal(ledger(env).length, 0, 'nothing reserved');
  const rows = calls(env);
  assert.equal(rows.length, bad.length);
  for (const r of rows) {
    assert.equal(r.status, 'policy_denied');
    assert.ok(r.request_path && r.request_sha256, 'exact request kept even when refused');
    assert.ok(r.finished_at !== null && r.budget_id === null && r.output_path === null);
  }
});

test('budget: 5 USD hard stop counts open reservations; refused call sends nothing', async (t) => {
  const env = modelEnv(t);
  holdBudget(env, 4_960_000);                                 // open reservation (another call in flight)
  const body = editorBody();
  assert.ok(orEstimateMicro(body, EDITOR) > 40_000);
  const out = await env.runner.runOpenRouter('editor', body, ctx());
  assert.equal(out.status, 'budget_denied');
  assert.equal(env.or.completeCalls, 0);
  assert.equal(env.or.getCalls > 0, true, 'policy is checked first');
  const [row] = calls(env);
  assert.match(row.error ?? '', /cap 5000000/);
  assert.equal(ledger(env).length, 1, 'denial adds no ledger row');

  // A small Jev call still fits under the cap.
  env.jev.push({});
  const j = await env.runner.runJev(jevRequest({ jevText: () => ({ subject: 'a', body: 'b' }) }, raw()), {
    messageSeq: null as unknown as number, signal: new AbortController().signal,
  });
  assert.equal(j.status, 'ok');
});

test('budget: above the 2 USD target calls continue and the day is only flagged', async (t) => {
  const env = modelEnv(t);
  const id = holdBudget(env, 2_100_000);
  env.budget.settle(id, 2_100_000, 'billed');
  env.or.push({});
  const out = await env.runner.runOpenRouter('editor', editorBody(), ctx());
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.output, { cuts: [] });
  const d = env.budget.today();
  assert.equal(d.overTarget, true);
  assert.ok(d.committedUsd < 5);
});

test('settlement: billed cost, computed usage, zero on 4xx, unknown without usage', async (t) => {
  const env = modelEnv(t);
  env.or.push(
    {},                                                         // usage with cost → billed
    { usage: { prompt_tokens: 2000, completion_tokens: 100 } }, // no cost → computed
    { httpStatus: 400 },                                        // 4xx before stream → zero
    { httpStatus: 500 },                                        // no usage → unknown
  );
  for (let i = 0; i < 4; i++) await env.runner.runOpenRouter('editor', editorBody(), ctx());
  const l = ledger(env);
  assert.deepEqual(l.map((x) => [x.status, x.cost_source, x.actual_micro]), [
    ['settled', 'billed', 169],
    ['settled', 'computed', Math.ceil(2000 * 0.147 + 100 * 0.441)],
    ['settled', 'zero', 0],
    ['unknown', null, null],
  ]);
  assert.equal(l[0].reserved_micro, orEstimateMicro(editorBody(), EDITOR), 'reservation = conservative upper bound');
  assert.ok(l[0].reserved_micro >= 56_448, 'covers the full output window');
  assert.deepEqual(calls(env).map((c) => c.status), ['ok', 'ok', 'http_error', 'http_error']);
  // unknown stays counted at its reservation
  assert.equal(env.budget.committed('2026-11-26'), 169 + 339 + 0 + l[3].reserved_micro);
});

test('failure without output is logged: request, raw, times, status; no output artifact', async (t) => {
  const env = modelEnv(t);
  env.or.push({ httpStatus: 500 }, { transportError: true }, { content: 'not json' }, { stop: 'length' });
  const outs = [];
  for (let i = 0; i < 4; i++) outs.push(await env.runner.runOpenRouter('editor', editorBody(), ctx()));
  assert.deepEqual(outs.map((o) => o.status), ['http_error', 'transport_error', 'invalid_json', 'truncated']);
  assert.ok(outs.every((o) => o.output === null));
  for (const r of calls(env)) {
    assert.ok(r.request_path && r.raw_path, `${r.status}: request and raw kept`);
    assert.equal(r.output_path, null);
    assert.ok(r.started_at && r.finished_at);
    assert.equal(readFileSync(join(env.artifacts.root, r.request_path!), 'utf8').includes('[URL1] [KÓD]'), true);
  }
  assert.equal(calls(env)[0].http_status, 500);
});

test('timeout: an aborted call is unknown-billed and returns no result; a late result is never used', async (t) => {
  const env = modelEnv(t);
  // (a) the port honours the abort
  env.or.push({ hang: true });
  const c1 = timeoutCtrl();
  const p1 = env.runner.runOpenRouter('editor', editorBody(), ctx({ signal: c1.signal }));
  await flush();
  c1.abort(timeoutReason());
  const o1 = await p1;
  assert.equal(o1.status, 'timeout');
  assert.equal(o1.output, null);

  // (b) the port ignores the abort and answers later → stored and settled, but 'late'
  env.or.push({ delayMs: 5_000, ignoreAbort: true });
  const c2 = timeoutCtrl();
  const p2 = env.runner.runOpenRouter('editor', editorBody(), ctx({ signal: c2.signal }));
  await flush();
  c2.abort(timeoutReason());
  env.clock.advance(5_000);
  const o2 = await p2;
  assert.equal(o2.status, 'late');
  assert.equal(o2.output, null);

  // (c) the caller is no longer current before sending (e.g. build past its deadline): nothing reserved or sent
  const sent = env.or.completeCalls;
  const o3 = await env.runner.runOpenRouter('editor', editorBody(), ctx({ isCurrent: () => false }));
  assert.equal(o3.status, 'aborted');
  assert.equal(o3.output, null);
  assert.equal(env.or.completeCalls, sent);

  // (d) the caller stops being current while the call is in flight → stored and settled, but 'late'
  let current = true;
  env.or.push({ delayMs: 1_000 });
  const p4 = env.runner.runOpenRouter('editor', editorBody(), ctx({ isCurrent: () => current }));
  await flush();
  current = false;
  env.clock.advance(1_000);
  const o4 = await p4;
  assert.equal(o4.status, 'late');
  assert.equal(o4.output, null);

  const l = ledger(env);
  assert.equal(l[0].status, 'unknown', 'aborted without usage stays reserved');
  assert.deepEqual([l[1].status, l[1].cost_source], ['settled', 'billed']);
  const rows = calls(env);
  assert.deepEqual(rows.map((r) => r.status), ['timeout', 'late', 'aborted', 'late']);
  assert.ok(rows[1].output_path, 'late output kept for diagnostics');
});

test('served model, provider or tier outside the frozen configuration → policy_denied, still settled', async (t) => {
  const env = modelEnv(t);
  env.or.push({ served: { provider: 'Together' } }, { served: { tier: 'flex' } });
  const a = await env.runner.runOpenRouter('editor', editorBody(), ctx());
  const b = await env.runner.runOpenRouter('editor', editorBody(), ctx());
  assert.deepEqual([a.status, b.status], ['policy_denied', 'policy_denied']);
  assert.equal(a.output, null);
  assert.deepEqual(ledger(env).map((x) => x.cost_source), ['billed', 'billed']);
});

test('Jev: settles unknown without a price, computed with JEV_PRICE_USD_PER_MTOK; 4xx zero', async (t) => {
  const env = modelEnv(t);
  const req = jevRequest({ jevText: () => ({ subject: 'Ahoj', body: 'Text' }) }, raw());
  env.jev.push({}, { error: { status: 429, kind: 'http' } }, { error: { kind: 'invalid' } }, { error: { kind: 'transport' } });
  const outs = [];
  for (let i = 0; i < 4; i++) outs.push(await env.runner.runJev(req, { messageSeq: null as unknown as number, signal: new AbortController().signal }));
  assert.deepEqual(outs.map((o) => o.status), ['ok', 'http_error', 'invalid_json', 'transport_error']);
  assert.ok(outs[0].answers && !outs[1].answers);
  assert.deepEqual(ledger(env).map((x) => [x.kind, x.status, x.cost_source]), [
    ['jev', 'unknown', null], ['jev', 'settled', 'zero'], ['jev', 'unknown', null], ['jev', 'unknown', null],
  ]);
  const rows = calls(env);
  assert.equal(rows[0].provider, 'typesafe');
  assert.equal(rows[0].input_tokens, 4000);
  assert.ok(rows[0].raw_path && rows[0].request_path);

  const priced = modelEnv(t, { jevPrice: 0.042 });
  priced.jev.push({});
  await priced.runner.runJev(req, { messageSeq: null as unknown as number, signal: new AbortController().signal });
  assert.deepEqual(ledger(priced).map((x) => [x.status, x.cost_source, x.actual_micro]), [['settled', 'computed', Math.ceil(4005 * 0.042)]]);
});

test('Jev: late answer after timeout is not returned', async (t) => {
  const env = modelEnv(t);
  env.jev.push({ hang: true });
  const c = timeoutCtrl();
  const p = env.runner.runJev(jevRequest({ jevText: () => ({ subject: 'a', body: 'b' }) }, raw()), {
    messageSeq: null as unknown as number, signal: c.signal,
  });
  await flush();
  c.abort(timeoutReason());
  const o = await p;
  assert.deepEqual([o.status, o.answers], ['timeout', null]);
});

test('OpenRouter client: streams SSE through onChunk, parses usage/served fields, key only in the header', async () => {
  const clock = new FakeClock();
  const sse = [
    ': OPENROUTER PROCESSING\n\n',
    'data: {"model":"m1","provider":"DeepInfra","choices":[{"delta":{"reasoning":"x"}}]}\n\ndata: {"model":"m1","choi',
    'ces":[{"delta":{"content":"{\\"cuts\\":"}}]}\n\n',
    'data: {"service_tier":"priority","choices":[{"delta":{"content":"[2]}"},"finish_reason":"stop"}],',
    '"usage":{"prompt_tokens":10,"completion_tokens":3,"cost":0.0000015,"prompt_tokens_details":{"cached_tokens":2}}}\n\ndata: [DONE]\n\n',
  ];
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetch = async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const enc = new TextEncoder();
    return new Response(new ReadableStream({ start(c) { for (const s of sse) c.enqueue(enc.encode(s)); c.close(); } }), { status: 200 });
  };
  const port = createOpenRouter({ apiKey: 'sk-or-secret', clock, fetch });
  let raw = '';
  const r = await port.complete(editorBody(), { signal: new AbortController().signal, onChunk: (s) => { raw += s; } });
  assert.equal(raw, sse.join(''));
  assert.equal(r.text, '{"cuts":[2]}');
  assert.deepEqual([r.httpStatus, r.stopReason, r.servedModel, r.servedProvider, r.serviceTier], [200, 'stop', 'm1', 'DeepInfra', 'priority']);
  assert.deepEqual(r.usage, { promptTokens: 10, cachedTokens: 2, completionTokens: 3, reasoningTokens: 0, costUsd: 0.0000015 });
  assert.equal(r.firstTokenAt, clock.now());
  assert.equal(seen[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal((seen[0].init.headers as Record<string, string>).Authorization, 'Bearer sk-or-secret');
  assert.ok(!String(seen[0].init.body).includes('sk-or-secret'));

  // HTTP error: technical message only — status and a known code, never the provider's message (review C5); the raw
  // body stays in the protected raw artifact (onChunk).
  let errRaw = '';
  const errPort = createOpenRouter({ apiKey: 'sk-or-secret', clock, fetch: async () =>
    new Response('{"error":{"code":404,"message":"No endpoints found matching your data policy"}}', { status: 404 }) });
  const e = await errPort.complete(editorBody(), { signal: new AbortController().signal, onChunk: (c) => { errRaw += c; } });
  assert.equal(e.httpStatus, 404);
  assert.equal(e.error, 'HTTP 404 (code 404)');
  assert.match(errRaw, /No endpoints found/);

  // Abort mid-request
  const ctrl = new AbortController();
  const hangPort = createOpenRouter({ apiKey: 'k', clock, fetch: (_u, init) => new Promise((_r, rej) => {
    init.signal!.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }) });
  const hp = hangPort.complete(editorBody(), { signal: ctrl.signal, onChunk: () => {} });
  ctrl.abort();
  assert.equal((await hp).aborted, true);

  // Only the approved read paths for GET
  await assert.rejects(port.get('/credits' as '/models'), /path not allowed/);
});

test('no API key or secret ends up in the DB or artifacts', async (t) => {
  const env = modelEnv(t);
  env.or.push({}, { httpStatus: 500 });
  await env.runner.runOpenRouter('editor', editorBody(), ctx());
  await env.runner.runOpenRouter('segmenter', { ...editorBody(), max_tokens: 8000, reasoning: { effort: 'none' } }, ctx());
  const files = readdirSync(env.dir, { recursive: true }).map(String).filter((f) => statSync(join(env.dir, f)).isFile());
  for (const f of files) {
    const s = readFileSync(join(env.dir, f));
    assert.ok(!s.includes('Bearer') && !s.includes('sk-or'), f);
  }
});

function raw() {
  return { seq: 1, account: 'a@x.cz', gmailId: 'g1', internalDate: 0, contentStatus: 'ok' as const, from: 'x', subject: 's', body: 'b', textExtractionVersion: 2 };
}

// ── review C2: missing or invalid usage is not zero ──

test('C2: empty, partial or invalid usage settles as unknown (reservation stays counted); complete usage still settles', async (t) => {
  const env = modelEnv(t);
  env.or.push(
    { usage: {} },                                                          // empty
    { usage: { prompt_tokens: 2000 } },                                     // partial: no completion tokens, no cost
    { usage: { prompt_tokens: -5, completion_tokens: 'x', cost: 'free' } }, // invalid
    { usage: { prompt_tokens: 1.5, completion_tokens: 10 } },               // non-integer tokens
    { usage: { cost: 0.0002 } },                                            // valid billed cost alone → billed
    { usage: { prompt_tokens: 0, completion_tokens: 0 } },                  // real zeros → computed 0
  );
  for (let i = 0; i < 6; i++) await env.runner.runOpenRouter('editor', editorBody(), ctx());
  const l = ledger(env);
  assert.deepEqual(l.map((x) => [x.status, x.cost_source, x.actual_micro]), [
    ['unknown', null, null], ['unknown', null, null], ['unknown', null, null], ['unknown', null, null],
    ['settled', 'billed', 200], ['settled', 'computed', 0],
  ]);
  const reserved = l[0].reserved_micro;
  assert.equal(env.budget.committed('2026-11-26'), 4 * reserved + 200 + 0, 'unknown keeps the whole reservation');
});

test('C2: toOrUsage / orActualMicro distinguish missing from zero', () => {
  assert.equal(toOrUsage({}), null);
  assert.equal(toOrUsage({ prompt_tokens: 3 }), null);
  assert.equal(toOrUsage({ prompt_tokens: 3, completion_tokens: Number.NaN }), null);
  assert.deepEqual(toOrUsage({ prompt_tokens: 0, completion_tokens: 0 }),
    { promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0, costUsd: null });
  assert.equal(toOrUsage({ cost: 0.001 })?.costUsd, 0.001);
  // A hand-built usage with nothing usable is never priced at zero.
  assert.deepEqual(orActualMicro({ promptTokens: Number.NaN, cachedTokens: 0, completionTokens: 1, reasoningTokens: 0, costUsd: null }, EDITOR),
    { micro: null, source: null });
});

test('C2: a later incomplete usage event never overwrites an earlier valid one', () => {
  const p = createSseParser(new FakeClock());
  p.feed(`data: {"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"cost":0.00001}}

`);
  p.feed(`data: {"usage":{}}

data: {"usage":{"prompt_tokens":"oops"}}

`);
  p.end();
  assert.deepEqual(p.state.usage, { promptTokens: 10, cachedTokens: 0, completionTokens: 2, reasoningTokens: 0, costUsd: 0.00001 });
});

test('C5: a stream error keeps only a known code, never the provider message', () => {
  const p = createSseParser(new FakeClock());
  p.feed(`data: {"error":{"code":502,"message":"MAIL-SENTINEL quoted mail text"}}

`);
  assert.equal(p.state.error, 'stream error (code 502)');
  const q = createSseParser(new FakeClock());
  q.feed(`data: {"error":{"code":"MAIL SENTINEL text with spaces","message":"x"}}

`);
  assert.equal(q.state.error, 'stream error');
});
