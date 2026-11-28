import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256 } from '../src/artifacts.ts';
import { FROZEN_MODELS } from '../src/config.ts';
import type { CutsCheck, PreparedMessage, RawMessage, SegmenterInput, TextPipeline } from '../src/types.ts';
import { JEV_INPUT_VERSION } from '../src/models/jev.ts';
import { createTextPipeline } from '../src/text/pipeline.ts';
import { createJevWorker, JEV_UNSAFE_INPUT } from '../src/work/jevWorker.ts';
import { createSegWorker } from '../src/work/segWorker.ts';
import { calls, flush, holdBudget, ledger, modelEnv, type ModelEnv } from './fakes/modelEnv.ts';

// Stub TextPipeline (WP3 is built in parallel): only the parts the workers use.
const CODE = /\b\d{6}\b/g;
const SEG_CONFIG = 'cfg-seg-1';
const SCHEMA = { type: 'object', additionalProperties: false, required: ['cuts'], properties: { cuts: { type: 'array', items: { type: 'integer' } } } };

type Pipe = Pick<TextPipeline, 'jevText' | 'prepare' | 'segmenterInput' | 'checkCuts' | 'isAuthSubject'>;
const pipeline: Pipe = {
  jevText: (r: RawMessage) => ({ subject: r.subject.replace(CODE, '[KÓD]'), body: r.body.replace(CODE, '[KÓD]') }),
  isAuthSubject: (s: string) => /kód|code/i.test(s),
  prepare: (r: RawMessage, o: { isAuth: boolean }): PreparedMessage => ({
    seq: r.seq, prepVersion: 1, isAuth: o.isAuth, from: r.from, subject: r.subject, body: r.body, links: [], leak: 'ok',
  }),
  segmenterInput: (p: PreparedMessage): SegmenterInput => {
    const blocks = p.body.split('\n\n').length;
    const user = `Newsletter k rozdělení. Tělo je rozdělené na ${blocks} očíslovaných bloků.\n\n${p.body}`;
    return { system: 'SEGMENT-C', user, inputSha256: sha256(user), configSha256: SEG_CONFIG, blocks };
  },
  checkCuts: (p: PreparedMessage, out: unknown): CutsCheck => {
    const n = p.body.split('\n\n').length;
    const c = (out as { cuts?: unknown })?.cuts;
    const ok = out && typeof out === 'object' && Object.keys(out).length === 1 && Array.isArray(c) &&
      c.every((x, i) => Number.isInteger(x) && x >= 2 && x <= n && (i === 0 || x > c[i - 1]));
    return ok ? { ok: true, snippets: [] } : { ok: false, errors: ['cuts invalid'] };
  },
};

const HOUR = 3_600_000;

function seedAccount(env: ModelEnv) {
  env.db.run("INSERT OR IGNORE INTO accounts (account, status) VALUES ('a@x.cz', 'ok')");
}

function addMessage(env: ModelEnv, o: { id: string; ageH?: number; subject?: string; body?: string; content?: 'ok' | 'retrying'; state?: string }): number {
  seedAccount(env);
  const now = env.clock.now();
  const seq = env.db.run(
    `INSERT INTO messages (account, gmail_id, internal_date, ingested_at, ingest_via, state, state_at)
     VALUES ('a@x.cz', ?, ?, ?, 'history', ?, ?)`, o.id, now - (o.ageH ?? 1) * HOUR, now, o.state ?? 'pending', now,
  ).lastInsertRowid;
  env.db.run(
    `INSERT INTO message_content (seq, status, from_hdr, subject, body, text_extraction_version, attempts, fetched_at)
     VALUES (?, ?, 'Odesílatel <s@example.cz>', ?, ?, 2, 1, ?)`,
    seq, o.content ?? 'ok', o.subject ?? `Předmět ${o.id}`, o.body ?? 'Tělo zprávy.', now,
  );
  return seq;
}

function resolveBootstrap(env: ModelEnv, status = 'resolved') {
  env.db.run(
    `INSERT OR REPLACE INTO bootstrap (id, status, activation_from, t20_sources_json) VALUES (1, ?, 0, '{}')`, status,
  );
}

function jevOk(env: ModelEnv, seq: number, type: string, multi: string) {
  const call = env.db.run(
    `INSERT INTO model_calls (kind, provider, model, endpoint, config_sha256, status, boot_id, started_at, message_seq)
     VALUES ('jev', 'typesafe', 'jev-1.14.0', 'x', 'c', 'ok', 'b', 0, ?)`, seq,
  ).lastInsertRowid;
  env.db.run(
    `INSERT INTO jev_results (message_seq, call_id, status, jev_input_version, message_type, multiple_topics, answers_json, created_at)
     VALUES (?, ?, 'ok', 2, ?, ?, '{}', 0)`, seq, call, type, multi,
  );
}

const jevWorker = (env: ModelEnv, o: { enabled?: boolean } = {}) => createJevWorker({
  db: env.db, clock: env.clock, runner: env.runner, pipeline, events: env.events, enabled: o.enabled ?? true, authWindowH: 24,
});
const segWorker = (env: ModelEnv) => createSegWorker({
  db: env.db, clock: env.clock, runner: env.runner, pipeline, model: FROZEN_MODELS.segmenter, schema: SCHEMA, timeoutMs: 60_000,
});
const segCalls = (env: ModelEnv) => calls(env).filter((c) => c.kind === 'segmenter');
const results = (env: ModelEnv) => env.db.all<{ message_seq: number; status: string; message_type: string | null; jev_input_version: number }>(
  'SELECT * FROM jev_results ORDER BY id');
const segs = (env: ModelEnv) => env.db.all<{ status: string; cuts_json: string | null; errors_json: string | null; call_id: number | null }>(
  'SELECT * FROM segmentations ORDER BY created_at, rowid');

test('jev worker: request carries no code and no sender; auth result raises an SSE event', async (t) => {
  const env = modelEnv(t);
  resolveBootstrap(env);
  const seq = addMessage(env, { id: 'otp', subject: 'Váš kód 482913', body: 'Ověřovací kód: 482913\nPlatí 10 minut.' });
  env.jev.push({ choices: { message_type: 'Autentizace' } });
  await jevWorker(env).runOnce();

  const req = env.jev.requests[0];
  const sent = JSON.stringify(req);
  assert.ok(!sent.includes('482913'), 'code redacted before Jev');
  assert.ok(!sent.includes('s@example.cz') && !sent.includes('a@x.cz') && !sent.includes('"otp"'));
  assert.equal(req.state.subject, 'Váš kód [KÓD]');
  const stored = readFileSync(join(env.artifacts.root, calls(env)[0].request_path!), 'utf8');
  assert.ok(!stored.includes('482913'), 'stored request has no code either');

  assert.deepEqual(results(env).map((r) => [r.message_seq, r.status, r.message_type, r.jev_input_version]), [[seq, 'ok', 'Autentizace', JEV_INPUT_VERSION]]);
  assert.deepEqual(env.seen, [{ type: 'auth_message', data: { account: 'a@x.cz', gmailId: 'otp', receivedAt: env.clock.now() - HOUR } }]);
  assert.equal(env.db.get<{ state: string }>('SELECT state FROM messages WHERE seq = ?', seq)?.state, 'pending', 'delta unchanged');

  await jevWorker(env).runOnce();
  assert.equal(env.jev.requests.length, 1, 'classified messages are not sent again');
});

test('jev worker: newest first, at most 2 attempts, before bootstrap only the auth window', async (t) => {
  const env = modelEnv(t);
  const recent = addMessage(env, { id: 'recent', ageH: 2 });
  addMessage(env, { id: 'old', ageH: 30 });
  addMessage(env, { id: 'nocontent', ageH: 1, content: 'retrying' });
  addMessage(env, { id: 'done', ageH: 1, state: 'processed_t20' });
  env.jev.push({ error: { status: 500, kind: 'http' } }, { error: { kind: 'transport' } });
  const w = jevWorker(env);
  await w.runOnce();
  await w.runOnce();
  await w.runOnce();                                          // third pass: attempts exhausted, nothing sent
  assert.equal(env.jev.requests.length, 2);
  assert.deepEqual(results(env).map((r) => [r.message_seq, r.status]), [[recent, 'error'], [recent, 'error']]);

  resolveBootstrap(env);
  env.jev.push({});
  await w.runOnce();
  assert.equal(results(env).at(-1)?.status, 'ok', 'after resolution the older message is classified');
  assert.equal(env.jev.requests.length, 3);

  const off = modelEnv(t);
  addMessage(off, { id: 'x' });
  await jevWorker(off, { enabled: false }).runOnce();
  assert.equal(calls(off).length, 0, 'JEV_ENABLED=0 → no calls');
});

test('jev worker: budget exhausted → no call, no attempt recorded, message stays queued', async (t) => {
  const env = modelEnv(t);
  resolveBootstrap(env);
  addMessage(env, { id: 'a' });
  addMessage(env, { id: 'b' });
  const hold = holdBudget(env, 5_000_000);
  const w = jevWorker(env);
  await w.runOnce();
  assert.equal(env.jev.requests.length, 0);
  assert.equal(results(env).length, 0);
  // Concurrency 2: both lanes may be refused, then the pass stops taking new messages.
  assert.ok(calls(env).length <= 2 && calls(env).every((c) => c.status === 'budget_denied'));

  env.budget.settle(hold, 0, 'zero');                         // budget frees up (settlement / next day)
  env.jev.push({}, {});
  await w.runOnce();
  assert.deepEqual(results(env).map((r) => r.status), ['ok', 'ok']);
});

test('jev worker: a hanging call times out after 60 s on the clock; late answer not stored as ok', async (t) => {
  const env = modelEnv(t);
  resolveBootstrap(env);
  addMessage(env, { id: 'slow' });
  env.jev.push({ hang: true });
  const p = jevWorker(env).runOnce();
  await flush();
  env.clock.advance(60_000);
  await p;
  assert.equal(calls(env)[0].status, 'timeout');
  assert.deepEqual(results(env).map((r) => r.status), ['error']);
  assert.equal(ledger(env)[0].status, 'unknown');
});

test('seg worker: not called before bootstrap resolution; cache hit for identical input + config', async (t) => {
  const env = modelEnv(t);
  const body = 'Úvod\n\nNovinka 1\n\nNovinka 2';
  const a = addMessage(env, { id: 'nl1', body, ageH: 2 });
  const b = addMessage(env, { id: 'nl2', body, ageH: 1 });    // identical normalized input
  const c = addMessage(env, { id: 'nl3', body: 'Jiný\n\ntext' });
  const notCandidate = addMessage(env, { id: 'one', body: 'Jedno téma' });
  jevOk(env, a, 'Newsletter', 'Ano');
  jevOk(env, b, 'Newsletter', 'Ano');
  jevOk(env, c, 'Newsletter', 'Ano');
  jevOk(env, notCandidate, 'Newsletter', 'Ne');

  const w = segWorker(env);
  await w.runOnce();
  assert.equal(env.or.completeCalls, 0, 'bootstrap unresolved → no segmentation');

  resolveBootstrap(env);
  env.or.push({ content: '{"cuts":[2]}' }, { content: '{"cuts":[2]}' });
  await w.runOnce();
  assert.equal(env.or.completeCalls, 2, 'nl1 and nl2 share one cached result; nl3 has its own');
  assert.deepEqual(segs(env).map((s) => [s.status, s.cuts_json]), [['ok', '[2]'], ['ok', '[2]']]);
  const sent = env.or.bodies[0];
  assert.deepEqual([sent.reasoning, sent.max_tokens, sent.provider], [
    { effort: 'none' }, 8000,
    { only: ['deepinfra/fp8/priority'], allow_fallbacks: false, require_parameters: true, data_collection: 'deny', zdr: true },
  ]);

  await w.runOnce();
  assert.equal(env.or.completeCalls, 2, 'second run: 0 calls (cache)');
  assert.equal(segCalls(env).length, 2);
});

test('seg worker: invalid cuts, HTTP error and timeout are recorded as fallback, never ok, not retried', async (t) => {
  const env = modelEnv(t);
  resolveBootstrap(env);
  const mk = (id: string, ageH: number) => {
    const s = addMessage(env, { id, ageH, body: `${id}\n\nA\n\nB` });
    jevOk(env, s, 'Newsletter', 'Ano');
  };
  mk('bad-cuts', 1);
  mk('http', 2);
  mk('slow', 3);
  mk('notjson', 4);
  env.or.push({ content: '{"cuts":[3,2]}' }, { httpStatus: 500 }, { hang: true }, { content: 'nope' });
  const w = segWorker(env);
  const p = w.runOnce();
  for (let i = 0; i < 3; i++) await flush();
  env.clock.advance(60_000);                                  // only the hanging call is pending by now
  await p;
  assert.deepEqual(segCalls(env).map((c) => c.status), ['ok', 'http_error', 'timeout', 'invalid_json']);
  const rows = segs(env);
  assert.deepEqual(rows.map((s) => s.status), ['invalid', 'error', 'error', 'invalid']);
  assert.ok(rows.every((s) => s.call_id !== null && s.errors_json));
  assert.match(rows[2].errors_json!, /timeout/);

  await w.runOnce();
  assert.equal(env.or.completeCalls, 4, 'fallbacks are cached; no retry');
});

test('seg worker: budget or policy denial records nothing and keeps the message queued', async (t) => {
  const env = modelEnv(t);
  resolveBootstrap(env);
  const s = addMessage(env, { id: 'nl', body: 'X\n\nY' });
  jevOk(env, s, 'Newsletter', 'Ano');
  const hold = holdBudget(env, 4_999_000);
  const w = segWorker(env);
  await w.runOnce();
  assert.equal(segCalls(env)[0].status, 'budget_denied');
  assert.equal(segs(env).length, 0);

  env.budget.settle(hold, 0, 'zero');
  env.or.push({ content: '{"cuts":[2]}' });
  await w.runOnce();
  assert.deepEqual(segs(env).map((x) => x.status), ['ok'], 'queued message segmented once budget is free');

  const pol = modelEnv(t);
  resolveBootstrap(pol);
  const s2 = addMessage(pol, { id: 'nl', body: 'X\n\nY' });
  jevOk(pol, s2, 'Newsletter', 'Ano');
  pol.or.facts.zdr.data = [];
  await segWorker(pol).runOnce();
  assert.equal(segCalls(pol)[0].status, 'policy_denied');
  assert.equal(segs(pol).length, 0);
  assert.equal(pol.or.completeCalls, 0);
});

test('seg worker (review O1): an unsegmentable message is skipped without a call; the others still run', async (t) => {
  const env = modelEnv(t);
  resolveBootstrap(env);
  const bad = addMessage(env, { id: 'unsegmentable', ageH: 1, body: 'UNSEGMENTABLE\n\nA' });
  const good = addMessage(env, { id: 'ok', ageH: 2, body: 'Dobrý\n\nA\n\nB' });
  jevOk(env, bad, 'Newsletter', 'Ano');
  jevOk(env, good, 'Newsletter', 'Ano');
  const strict: Pipe = { ...pipeline, segmenterInput: (p) => {
    if (p.body.startsWith('UNSEGMENTABLE')) throw new Error('segmentation frame: "Links:" table inside the body, not segmentable');
    return pipeline.segmenterInput(p);
  } };
  const errors: unknown[] = [];
  const w = createSegWorker({
    db: env.db, clock: env.clock, runner: env.runner, pipeline: strict, model: FROZEN_MODELS.segmenter, schema: SCHEMA,
    timeoutMs: 60_000, onError: (e) => errors.push(e),
  });
  env.or.push({ content: '{"cuts":[2]}' });
  await w.runOnce();
  assert.deepEqual(errors, []);
  assert.equal(env.or.completeCalls, 1, 'only the segmentable message is sent');
});

test('jev worker (review C1): an unrecognized scheme URI (otpauth secret) never reaches Jev or a stored request', async (t) => {
  const env = modelEnv(t);
  resolveBootstrap(env);
  const secret = 'JBSWY3DPEHPK3PXP';
  const seq = addMessage(env, { id: 'totp', subject: 'Nastavení 2FA',
    body: `Naskenujte QR nebo zadejte otpauth://totp/Acme:me?secret=${secret}&issuer=Acme do aplikace.` });
  const safe = addMessage(env, { id: 'safe', ageH: 2, body: 'Běžná zpráva s odkazem https://example.com/a.' });
  env.jev.push({ choices: { message_type: 'Ostatní' } });
  const w = createJevWorker({
    db: env.db, clock: env.clock, runner: env.runner, pipeline: createTextPipeline(), events: env.events, enabled: true,
    authWindowH: 24, bootId: env.bootId,
  });
  await w.runOnce();
  assert.equal(env.jev.requests.length, 1, 'only the safe message was sent');
  assert.ok(!JSON.stringify(env.jev.requests).includes(secret));
  const denied = calls(env).filter((c) => c.message_seq === seq);
  assert.equal(denied.length, 1);
  assert.deepEqual([denied[0].status, denied[0].error, denied[0].request_path, denied[0].budget_id],
    ['policy_denied', JEV_UNSAFE_INPUT, null, null]);
  assert.deepEqual(results(env).filter((r) => r.message_seq === seq).map((r) => r.status), ['error']);
  assert.deepEqual(results(env).filter((r) => r.message_seq === safe).map((r) => r.status), ['ok']);
  // Nothing on disk carries the secret; the message is not retried.
  const files = readdirSync(env.artifacts.root, { recursive: true }).map(String);
  for (const f of files) {
    const p = join(env.artifacts.root, f);
    if (statSync(p).isFile()) assert.ok(!readFileSync(p, 'utf8').includes(secret), f);
  }
  await w.runOnce();
  assert.equal(calls(env).filter((c) => c.message_seq === seq).length, 1, 'not retried');
});

test('seg worker (review C5): invalid output and errors are stored as internal codes only, never model text', async (t) => {
  const env = modelEnv(t);
  resolveBootstrap(env);
  const SENT = 'MAIL-SENTINEL private mail text';
  const s1 = addMessage(env, { id: 'echo', ageH: 1, body: 'echo\n\nA\n\nB' });
  const s2 = addMessage(env, { id: 'stream', ageH: 2, body: 'stream\n\nA\n\nB' });
  jevOk(env, s1, 'Newsletter', 'Ano');
  jevOk(env, s2, 'Newsletter', 'Ano');
  // Real pipeline semantics for checkCuts: extra keys and non-integer cuts quote the model output.
  const real = createTextPipeline();
  const strict: Pipe = { ...pipeline, checkCuts: (p, out) => real.checkCuts({ ...p, links: [] }, out) };
  const w = createSegWorker({
    db: env.db, clock: env.clock, runner: env.runner, pipeline: strict, model: FROZEN_MODELS.segmenter, schema: SCHEMA, timeoutMs: 60_000,
  });
  env.or.push({ content: JSON.stringify({ cuts: [SENT], [SENT]: 1 }) }, { content: '{"cuts":', streamError: SENT });
  await w.runOnce();
  const rows = segs(env);
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.ok(!`${r.cuts_json}${r.errors_json}`.includes('MAIL-SENTINEL'), `${r.cuts_json} ${r.errors_json}`);
    assert.ok(r.errors_json && JSON.parse(r.errors_json).length > 0);
  }
  for (const c of calls(env)) assert.ok(!(c.error ?? '').includes('MAIL-SENTINEL'), String(c.error));
});

test('checkCuts (review C5): error texts carry codes, indexes and counts, never model-provided keys or values', () => {
  const real = createTextPipeline();
  const p = real.prepare({ seq: 1, account: 'a', gmailId: 'g', internalDate: 0, contentStatus: 'ok', from: 'x', subject: 's',
    body: 'Jedna\n\nDvě\n\nTři', textExtractionVersion: 2 }, { isAuth: false });
  for (const out of [{ cuts: ['MAIL-SENTINEL'] }, { cuts: [2], 'MAIL-SENTINEL key': 1 }, { cuts: 'MAIL-SENTINEL' }, 'MAIL-SENTINEL']) {
    const c = real.checkCuts(p, out);
    assert.equal(c.ok, false);
    if (!c.ok) for (const e of c.errors) assert.ok(!e.includes('MAIL-SENTINEL'), e);
  }
});
