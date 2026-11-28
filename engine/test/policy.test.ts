import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FROZEN_MODELS, OPENROUTER_PROVIDER } from '../src/config.ts';
import { bodyProblems, expectedProvider, POLICY_NEG_TTL_MS, POLICY_TTL_MS } from '../src/models/policy.ts';
import type { OrRequestBody } from '../src/types.ts';
import { calls, ledger, modelEnv } from './fakes/modelEnv.ts';

const SEG = FROZEN_MODELS.segmenter;

function segBody(over: Partial<OrRequestBody> = {}): OrRequestBody {
  return {
    model: SEG.model, max_tokens: SEG.maxTokens, stream: true, reasoning: { effort: 'none' },
    provider: expectedProvider(SEG),
    response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema: {} } },
    usage: { include: true },
    messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }],
    ...over,
  };
}

test('policy body: the approved provider block is exactly the frozen one', () => {
  assert.deepEqual(expectedProvider(SEG), {
    only: ['deepinfra/fp8/priority'], allow_fallbacks: false, require_parameters: true, data_collection: 'deny', zdr: true,
  });
  assert.deepEqual(bodyProblems(segBody(), SEG), []);
  const { only: _only, ...noOnly } = OPENROUTER_PROVIDER;
  assert.ok(bodyProblems(segBody({ provider: noOnly }), SEG).length > 0, 'missing `only` is refused');
  assert.ok(bodyProblems(segBody({ provider: { ...noOnly, only: ['deepinfra/fp8/priority', 'together'] } }), SEG).length > 0,
    'a second endpoint is refused');
  assert.ok(bodyProblems(segBody({ stream: false as unknown as true }), SEG).length > 0);
  assert.ok(bodyProblems(segBody({ messages: [{ role: 'assistant' as 'user', content: 'x' }] }), SEG).length > 0);
});

test('policy facts: ZDR, active endpoint, parameters, price, max output and effort are all required', async (t) => {
  const cases: Array<[string, (f: ReturnType<typeof modelEnv>['or']['facts']) => void, RegExp]> = [
    ['not ZDR', (f) => { f.zdr.data = []; }, /ZDR/],
    ['inactive', (f) => { f.endpoints.data.endpoints[0].status = 1; }, /status 1/],
    ['no response_format', (f) => { f.endpoints.data.endpoints[0].supported_parameters = ['reasoning']; }, /response_format/],
    ['price changed', (f) => { f.endpoints.data.endpoints[0].pricing.prompt = '0.00000021'; }, /price/],
    ['small max output', (f) => { f.endpoints.data.endpoints[0].max_completion_tokens = 4000; }, /max output/],
    ['no effort none', (f) => { f.models.data[0].reasoning.supported_efforts = ['high']; }, /effort none/],
    ['endpoint missing', (f) => { f.endpoints.data.endpoints = []; }, /not found/],
  ];
  for (const [name, mutate, re] of cases) {
    const env = modelEnv(t);
    mutate(env.or.facts);
    const out = await env.runner.runOpenRouter('segmenter', segBody(), { signal: new AbortController().signal, artifactDir: 'calls/{call}' });
    assert.equal(out.status, 'policy_denied', name);
    assert.match(calls(env)[0].error ?? '', re, name);
    assert.equal(env.or.completeCalls, 0, name);
    assert.equal(ledger(env).length, 0, name);
  }
});

test('policy facts: unverifiable (GET fails) → refused; facts are cached for 1 h', async (t) => {
  const env = modelEnv(t);
  env.or.failGet = true;
  const ctx = { signal: new AbortController().signal, artifactDir: 'calls/{call}' };
  assert.equal((await env.runner.runOpenRouter('segmenter', segBody(), ctx)).status, 'policy_denied');
  assert.match(calls(env)[0].error ?? '', /policy check failed: OpenRouter GET .* HTTP 503/);

  env.or.failGet = false;
  env.or.push({}, {}, {});
  await env.runner.runOpenRouter('segmenter', segBody(), ctx);
  const gets = env.or.getCalls;
  await env.runner.runOpenRouter('segmenter', segBody(), ctx);
  assert.equal(env.or.getCalls, gets, 'cached');
  env.clock.advance(POLICY_TTL_MS);
  await env.runner.runOpenRouter('segmenter', segBody(), ctx);
  assert.ok(env.or.getCalls > gets, 'refreshed after 1 h');
});

// Fallback endpoints (26. 11. 2026): listed like OpenRouter lists them (no service tier), frozen prices.
function addFallbackFacts(f: ReturnType<typeof modelEnv>['or']['facts'], o: { cohereStatus?: number; cohereTier?: string } = {}) {
  for (const [tag, provider, pin, pout, status] of [
    ['cohere/fp8', 'Cohere', '0.000000115', '0.0000004', o.cohereStatus ?? 0],
    ['crusoe/fp8', 'Crusoe', '0.0000001885', '0.00000078', 0],
  ] as const) {
    (f.zdr.data as Array<Record<string, unknown>>).push({ model_id: SEG.model, tag, provider_name: provider,
      service_tier: tag === 'cohere/fp8' ? o.cohereTier ?? null : null });
    (f.endpoints.data.endpoints as Array<Record<string, unknown>>).push({ tag, provider_name: provider, status,
      max_completion_tokens: 384000, supported_parameters: ['reasoning', 'response_format', 'max_tokens'],
      pricing: { prompt: pin, completion: pout } });
  }
}

const ctx0 = () => ({ signal: new AbortController().signal, artifactDir: 'calls/{call}' });

test('fallback: primary endpoint down → the call is pinned to the first approved fallback, priced and recorded there', async (t) => {
  const env = modelEnv(t);
  addFallbackFacts(env.or.facts);
  env.or.facts.endpoints.data.endpoints[0].status = -2;
  env.or.push({ served: { provider: 'Cohere' }, usage: { prompt_tokens: 1000, completion_tokens: 50 } });
  const out = await env.runner.runOpenRouter('segmenter', segBody(), ctx0());
  assert.equal(out.status, 'ok');
  assert.deepEqual(env.or.bodies[0].provider, expectedProvider({ endpoint: 'cohere/fp8' }), 'pinned to one endpoint, no fallbacks');
  const c = calls(env)[0];
  assert.equal(c.endpoint, 'cohere/fp8');
  const req = JSON.parse(readFileSync(join(env.dir, 'artifacts', c.request_path!), 'utf8')) as OrRequestBody;
  assert.deepEqual(req.provider, expectedProvider({ endpoint: 'cohere/fp8' }), 'request.json is the body actually sent');
  assert.equal(ledger(env)[0].actual_micro, Math.ceil(1000 * 0.115 + 50 * 0.4), 'computed at the fallback price');
});

test('fallback: all approved endpoints refused → policy_denied naming each; tier must match the frozen one', async (t) => {
  const env = modelEnv(t);
  addFallbackFacts(env.or.facts, { cohereTier: 'flex' });
  env.or.facts.endpoints.data.endpoints[0].status = -2;
  env.or.facts.endpoints.data.endpoints[2].status = -5;
  const out = await env.runner.runOpenRouter('segmenter', segBody(), ctx0());
  assert.equal(out.status, 'policy_denied');
  const err = calls(env)[0].error ?? '';
  assert.match(err, /deepinfra\/fp8\/priority: endpoint status -2/);
  assert.match(err, /cohere\/fp8: service tier flex differs from the frozen none/);
  assert.match(err, /crusoe\/fp8: endpoint status -5/);
  assert.equal(env.or.completeCalls, 0);
  assert.equal(ledger(env).length, 0);
});

test('fallback: a refused endpoint is re-checked after 1 min, a passing one is cached for 1 h; primary returns', async (t) => {
  const env = modelEnv(t);
  addFallbackFacts(env.or.facts);
  env.or.facts.endpoints.data.endpoints[0].status = -2;
  env.or.push({ served: { provider: 'Cohere' } }, { served: { provider: 'Cohere' } }, {});
  await env.runner.runOpenRouter('segmenter', segBody(), ctx0());
  const gets = env.or.getCalls;
  env.or.facts.endpoints.data.endpoints[0].status = 0;          // DeepInfra recovers
  env.clock.advance(POLICY_NEG_TTL_MS - 1);
  await env.runner.runOpenRouter('segmenter', segBody(), ctx0());
  assert.equal(env.or.getCalls, gets, 'within 1 min: cached facts, still the fallback');
  env.clock.advance(1);
  await env.runner.runOpenRouter('segmenter', segBody(), ctx0());
  assert.ok(env.or.getCalls > gets, 'refused primary re-checked after 1 min');
  assert.deepEqual(calls(env).map((c) => c.endpoint), ['cohere/fp8', 'cohere/fp8', 'deepinfra/fp8/priority']);
  assert.deepEqual(calls(env).map((c) => c.status), ['ok', 'ok', 'ok']);
});
