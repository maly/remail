import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { loadConfig } from '../src/config.ts';
import { createEventBus } from '../src/events.ts';
import { EngineError } from '../src/errors.ts';

test('defaults follow §15.5', () => {
  const c = loadConfig({}, '/srv/remail');
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 3100);
  assert.equal(c.dataDir, resolve('/srv/remail', 'engine-data'));
  assert.equal(c.dbPath, resolve('/srv/remail', 'engine-data', 'engine.db'));
  assert.equal(c.googleRedirectUri, 'http://localhost:3100/auth/google/callback');
  assert.equal(c.importTokensFrom, null);
  assert.equal(c.budgetCapMicro, 5_000_000);
  assert.equal(c.budgetTargetMicro, 2_000_000);
  assert.equal(c.jevEnabled, true);
  assert.equal(c.jevReserveUsdPerMTok, 0.5);
  assert.equal(c.jevPriceUsdPerMTok, null);
  assert.equal(c.artifactRetentionDays, null);
  assert.equal(c.editorInputTokenLimit, 900_000);
  assert.deepEqual([c.syncIntervalS, c.buildTimeoutS, c.buildSyncTimeoutS, c.segTimeoutS, c.editionTtlH, c.authWindowH,
    c.scheduleCatchupMin], [30, 600, 90, 60, 72, 24, 180]);
  assert.equal(c.models.editor.maxTokens, 128_000);
  assert.equal(c.models.segmenter.reasoningEffort, 'none');
  assert.equal(c.models.jev.model, 'jev-1.14.0');
});

test('overrides, decimal comma and validation', () => {
  const c = loadConfig({ ENGINE_PORT: '3200', JEV_RESERVE_USD_PER_MTOK: '0,75', JEV_ENABLED: '0',
    ENGINE_IMPORT_TOKENS_FROM: '../data/tokens.json', ENGINE_DATA_DIR: '/data' }, '/srv/remail/engine');
  assert.equal(c.googleRedirectUri, 'http://localhost:3200/auth/google/callback');
  assert.equal(c.jevReserveUsdPerMTok, 0.75);
  assert.equal(c.jevEnabled, false);
  assert.equal(c.importTokensFrom, resolve('/srv/remail/engine', '../data/tokens.json'));
  assert.equal(c.dataDir, resolve('/data'));
  assert.throws(() => loadConfig({ ENGINE_PORT: 'x' }), /ENGINE_PORT/);
  assert.throws(() => loadConfig({ BUDGET_TARGET_USD: '6' }), /BUDGET_TARGET_USD/);
  assert.throws(() => loadConfig({ JEV_ENABLED: 'maybe' }), /JEV_ENABLED/);
});

test('host must be loopback; 0.0.0.0 only inside Docker', () => {
  assert.equal(loadConfig({ ENGINE_HOST: '::1' }).host, '::1');
  assert.throws(() => loadConfig({ ENGINE_HOST: '192.168.1.5' }), /loopback/);
  assert.throws(() => loadConfig({ ENGINE_HOST: '0.0.0.0' }), /loopback/);
  assert.equal(loadConfig({ ENGINE_HOST: '0.0.0.0', ENGINE_DOCKER: '1' }).host, '0.0.0.0');
  assert.deepEqual(loadConfig({}).lanHosts, []);
});

test('LAN access: 0.0.0.0 only with explicit ENGINE_LAN_HOSTS (user decision 2026-12-01)', () => {
  const c = loadConfig({ ENGINE_HOST: '0.0.0.0', ENGINE_LAN_HOSTS: '192.168.1.250, Remail.Home ' });
  assert.equal(c.host, '0.0.0.0');
  assert.deepEqual(c.lanHosts, ['192.168.1.250', 'remail.home']);
  // The LAN names never widen the bind beyond 0.0.0.0 / loopback, and a specific LAN address is still refused.
  assert.throws(() => loadConfig({ ENGINE_HOST: '192.168.1.250', ENGINE_LAN_HOSTS: '192.168.1.250' }), /loopback/);
  // Only plain host names or IPv4 addresses: no ports, schemes, wildcards or empty entries.
  for (const bad of ['192.168.1.250:3100', 'http://192.168.1.250', '*', 'a,,b', 'evil example', '[::1]']) {
    assert.throws(() => loadConfig({ ENGINE_HOST: '0.0.0.0', ENGINE_LAN_HOSTS: bad }), /ENGINE_LAN_HOSTS/, bad);
  }
});

test('secrets never appear in JSON or inspect output', () => {
  const c = loadConfig({ OPENROUTER_API_KEY: 'sk-or-SECRET', TYPESAFE_API_KEY: 'ts-SECRET', GOOGLE_CLIENT_SECRET: 'g-SECRET' });
  assert.equal(c.secrets.openrouterApiKey, 'sk-or-SECRET');
  assert.equal(c.secrets.typesafeApiKey, 'ts-SECRET');
  for (const s of [JSON.stringify(c), inspect(c, { depth: 10 }), JSON.stringify(c.secrets), inspect(c.secrets)]) {
    assert.ok(!s.includes('SECRET'), s);
  }
  assert.ok(Object.isFrozen(c));
});

test('EngineError carries the HTTP status; the event bus isolates failing listeners', () => {
  assert.equal(new EngineError('expired').http, 410);
  assert.equal(new EngineError('busy').http, 409);
  const errors: unknown[] = [];
  const bus = createEventBus((e) => errors.push(e));
  const got: string[] = [];
  bus.on(() => { throw new Error('listener'); });
  const off = bus.on((e) => got.push(e.type));
  bus.emit({ type: 'editions_expired', data: { ids: [1] } });
  off();
  bus.emit({ type: 'editions_expired', data: { ids: [2] } });
  assert.deepEqual(got, ['editions_expired']);
  assert.equal(errors.length, 2);
});

test('review O7: hard limits of the spec cannot be raised by env (BUILD_TIMEOUT_S ≤ 600, BUDGET_CAP_USD ≤ 5)', () => {
  assert.equal(loadConfig({ BUILD_TIMEOUT_S: '600' }).buildTimeoutS, 600);
  assert.equal(loadConfig({ BUDGET_CAP_USD: '5' }).budgetCapMicro, 5_000_000);
  assert.equal(loadConfig({ BUDGET_CAP_USD: '4,5', BUDGET_TARGET_USD: '2' }).budgetCapMicro, 4_500_000);
  assert.throws(() => loadConfig({ BUILD_TIMEOUT_S: '601' }), /BUILD_TIMEOUT_S/);
  assert.throws(() => loadConfig({ BUDGET_CAP_USD: '5.01' }), /BUDGET_CAP_USD/);
  assert.throws(() => loadConfig({ BUDGET_CAP_USD: '50' }), /BUDGET_CAP_USD/);
});

test('korekce po vydání č. 1: PREPROCESS_WAIT_S defaults to 120 s and cannot be raised', () => {
  assert.equal(loadConfig({}).preprocessWaitS, 120);
  assert.equal(loadConfig({ PREPROCESS_WAIT_S: '0' }).preprocessWaitS, 0);
  assert.equal(loadConfig({ PREPROCESS_WAIT_S: '45' }).preprocessWaitS, 45);
  assert.throws(() => loadConfig({ PREPROCESS_WAIT_S: '121' }), /PREPROCESS_WAIT_S/);
});
