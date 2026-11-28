import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCache } from '../src/cache.js';
import { DIMENSIONS, JEV_ENDPOINT, JEV_MODEL, JevError, buildRequest, createJev, evaluateMany, evaluateMessage, summarize } from '../src/jev.js';

const KEY = 'test-secret-key-123';
const MESSAGE = {
  account: 'a@x.cz',
  id: 'm1',
  internalDate: 1000,
  receivedAt: new Date(1000).toISOString(),
  from: 'Odesílatel <sender@example.cz>',
  subject: 'Reset hesla https://example.com/reset?t=1',
  body: 'Klikněte na https://login.example.com/x?token=abc nebo www.example.org.\nKontakt: podpora@example.cz',
};

// A Jev-shaped answer: highest probability first option, all options listed.
function fakeResponse(request, model = 'jev-1.14.0') {
  const answers = {};
  for (const [key, q] of Object.entries(request.questions)) {
    const options = Object.keys(q.criteria);
    const probabilities = Object.fromEntries(options.map((o, i) => [o, i === 0 ? 0.6 : 0.4 / (options.length - 1)]));
    answers[key] = { type: 'choice', choice: options[0], confidence: 0.6, probabilities };
  }
  return { model, answers, usage: { input_tokens: 1234, output_tokens: 5 } };
}

// Mock fetch: records every call, answers with `reply(request)` or an HTTP error.
function mockFetch({ status = 200, body } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const payload = body ?? fakeResponse(JSON.parse(init.body));
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
  };
  return { fetch, calls };
}

function tmpCacheWithMessage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remail-jev-'));
  const cache = createCache(dir);
  cache.writeMessage(MESSAGE);
  cache.writeManifest({ id: 'cache-1', messages: [{ account: MESSAGE.account, id: MESSAGE.id, internalDate: 1000 }] });
  return { dir, cache };
}

const snapshot = (dir) =>
  Object.fromEntries(
    fs.readdirSync(dir, { recursive: true })
      .map(String)
      .filter((f) => !f.startsWith('jev') && fs.statSync(path.join(dir, f)).isFile())
      .map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]),
  );

test('request: five choice questions with the exact L0 options, in one request', () => {
  const r = buildRequest(MESSAGE);
  assert.equal(r.model, JEV_MODEL);
  assert.equal(r.model, 'jev-1.14.0');
  assert.deepEqual(Object.keys(r.questions), ['message_type', 'required_reaction', 'urgency', 'state_change', 'multiple_topics']);
  const options = Object.fromEntries(Object.entries(r.questions).map(([k, q]) => [k, Object.keys(q.criteria)]));
  assert.deepEqual(options, {
    message_type: ['Autentizace', 'Korespondence', 'Finance', 'Transakce', 'Newsletter', 'Automatický report', 'Upozornění', 'Propagace', 'Ostatní'],
    required_reaction: ['Provést akci', 'Odpovědět', 'Rozhodnout / schválit', 'Vzít na vědomí', 'Žádná', 'Nejasné'],
    urgency: ['Okamžitá', 'Konkrétní termín', 'Brzy bez termínu', 'Žádná', 'Nejasné'],
    state_change: ['Ano', 'Ne', 'Nejasné'],
    multiple_topics: ['Ano', 'Ne', 'Nejasné'],
  });
  for (const [key, q] of Object.entries(r.questions)) {
    assert.equal(q.type, 'choice');
    assert.ok(q.instructions.includes(DIMENSIONS.find((d) => d.key === key).label));
    assert.ok(q.instructions.includes('nezávisle'));
    for (const meaning of Object.values(q.criteria)) assert.ok(meaning.length > 10);
  }
});

test('request: promotional calls to action and offer deadlines are not reactions or urgency', () => {
  const { questions } = buildRequest(MESSAGE);
  const r = questions.required_reaction;
  assert.ok(r.instructions.includes(
    'Jakou reakci odesílatel skutečně očekává od příjemce? Rozlišuj požadavek na jednání od dobrovolné nabídky, pozvánky či marketingové výzvy. ' +
    'Výzvy typu „Kupte“, „Hlasujte“, „Objevte“ nebo „Prozkoumejte“ samy o sobě neznamenají požadovanou reakci.'));
  assert.equal(r.criteria['Žádná'], 'Zpráva nevyžaduje reakci a neoznamuje nic k věci, kterou příjemce má nebo používá. Zahrnuje obecné informace (např. jak se odesílateli daří, „zima se blíží“), dobrovolné nabídky, reklamní výzvy a pozvánky k účasti.');
  assert.equal(r.criteria['Vzít na vědomí'], 'Odesílatel oznamuje něco, co se týká služby, účtu, objednávky, smlouvy či jiné věci, kterou příjemce má nebo používá (z kontextu zprávy patrné), např. změnu podmínek, vylepšení služby nebo potvrzení provedené akce, aniž by očekával reakci; nebo výslovně žádá o seznámení s informací či její potvrzení, ale ne o další věcný úkon.');
  assert.equal(r.criteria['Odpovědět'], 'Odesílatel klade příjemci otázku nebo se od něj dožaduje informací.');
  assert.equal(r.criteria['Provést akci'], 'Odesílatel požaduje konkrétní úkon, např. zaplatit, doplnit údaje nebo něco nastavit.');

  const u = questions.urgency;
  assert.ok(u.instructions.includes(
    'Urči časovou naléhavost požadovaného jednání nebo časově kritické události. Rozlišuj skutečnou lhůtu od konce dobrovolné příležitosti. ' +
    'Konec slevy, hlasování nebo reklamní akce sám o sobě nepředstavuje naléhavost.'));
  assert.equal(u.criteria['Konkrétní termín'], 'Konkrétní lhůta pro požadované jednání nebo časově kritickou událost. Nezahrnuje pouhé datum konce dobrovolné nabídky či příležitosti.');
  assert.equal(u.criteria['Žádná'], 'Žádná skutečná časová naléhavost. Může obsahovat datum konce dobrovolné nabídky, hlasování nebo akce.');
  assert.equal(u.criteria['Okamžitá'], 'Zpráva se týká krátkého časového okna nebo výslovně požaduje okamžité jednání, např. OTP či magic link.');

  // the other three dimensions keep the L0 spec wording
  for (const key of ['message_type', 'state_change', 'multiple_topics']) assert.doesNotMatch(questions[key].instructions, /dobrovoln|Hlasujte|reklamní akce/);
  assert.equal(questions.state_change.criteria.Ne, 'Neoznamuje konkrétní změnu stavu ani problém; např. běžné potvrzení „kontrola proběhla, vše v pořádku“.');
});

test('spec: options, meanings and dimension notes match .devdoc/ReMail_L0_dimenzie.md', () => {
  const spec = fs.readFileSync(new URL('../.devdoc/ReMail_L0_dimenzie.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const plain = (t) => t.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  for (const d of DIMENSIONS) {
    const start = spec.indexOf(`. ${d.label}\n`);
    assert.ok(start > 0, `section ${d.label}`);
    const section = spec.slice(start, spec.indexOf('\n## ', start + 1));
    const rows = [...section.matchAll(/^\| \*\*(.+?)\*\* \| (.+) \|$/gm)].map((m) => [m[1], plain(m[2])]);
    assert.deepEqual(rows, Object.entries(d.options).map(([k, v]) => [k, plain(v)]), d.label);
    if (d.note) assert.ok(plain(section).includes(plain(d.note)), `note of ${d.label}`);
  }
});

test('request: only the URL-masked subject and body are sent (no sender, account, id, URL)', () => {
  const r = buildRequest(MESSAGE);
  assert.deepEqual(Object.keys(r.state), ['subject', 'body']);
  assert.equal(r.state.subject, 'Reset hesla [URL]');
  assert.equal(r.state.body, 'Klikněte na [URL] nebo [URL].\nKontakt: podpora@example.cz'); // e-mail addresses are not masked
  const sent = JSON.stringify(r);
  for (const leak of ['https://', 'www.example.org', 'token=abc', 'sender@example.cz', 'a@x.cz', '"m1"']) {
    assert.ok(!sent.includes(leak), `request must not contain ${leak}`);
  }
});

test('api: POSTs the request to System One with a Bearer key and returns the raw response', async () => {
  const { fetch, calls } = mockFetch();
  const classify = createJev({ apiKey: KEY, fetch });
  const request = buildRequest(MESSAGE);
  const response = await classify(request);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, JEV_ENDPOINT);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), request);
  assert.deepEqual(response, fakeResponse(request));
});

test('api: HTTP errors become readable errors without echoed input', async () => {
  const cases = [
    [401, { detail: 'Invalid API key' }, /HTTP 401 – neplatný nebo chybějící API klíč \(Invalid API key\)/],
    [403, { detail: { error_type: 'authentication_error', message: 'Must supply an API key!' } }, /HTTP 403 – neplatný nebo chybějící API klíč \(authentication_error: Must supply an API key!\)/],
    [429, { detail: 'rate limited' }, /HTTP 429 – překročen limit/],
    [400, { detail: { type: 'max_tokens_exceeded' } }, /HTTP 400 .*max_tokens_exceeded/],
    [422, { detail: [{ loc: ['body', 'questions'], msg: 'Field required', type: 'missing', input: 'TAJNÝ TEXT ZPRÁVY' }] }, /HTTP 422 .*body\.questions: Field required \(missing\)/],
    [500, null, /HTTP 500 – chyba API$/],
  ];
  for (const [status, body, re] of cases) {
    const classify = createJev({ apiKey: KEY, fetch: mockFetch({ status, body }).fetch });
    await assert.rejects(classify(buildRequest(MESSAGE)), (e) => {
      assert.ok(e instanceof JevError);
      assert.match(e.message, re);
      assert.ok(!e.message.includes('TAJNÝ TEXT') && !e.message.includes(KEY));
      return true;
    });
  }
  const offline = createJev({ apiKey: KEY, fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); } });
  await assert.rejects(offline(buildRequest(MESSAGE)), /síťová chyba \(ENOTFOUND\)/);
});

test('request: optional redact runs after URL masking and before normalization (engine, D4)', () => {
  const message = { subject: 'Váš kód 482913', body: 'Ověřovací kód: 482913  \n\n\n\nhttps://x.example.com/a?c=482913' };
  const seen = [];
  const redact = (s) => {
    seen.push(s);
    return s.replaceAll('482913', '[KÓD]');
  };
  const r = buildRequest(message, redact);
  assert.deepEqual(r.state, { subject: 'Váš kód [KÓD]', body: 'Ověřovací kód: [KÓD]\n\n[URL]' });
  assert.ok(seen.every((s) => !s.includes('https://')), 'redact sees URL-masked text');
  assert.ok(!JSON.stringify(r).includes('482913'));
  // Default stays identity: the test tool's request is unchanged.
  assert.deepEqual(buildRequest(MESSAGE, undefined), buildRequest(MESSAGE));
});

test('api: an optional abort signal cancels the call; errors carry a kind', async () => {
  const fetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const ctrl = new AbortController();
  const p = createJev({ apiKey: KEY, fetch })(buildRequest(MESSAGE), ctrl.signal);
  ctrl.abort();
  await assert.rejects(p, (e) => e instanceof JevError && e.kind === 'transport' && /přerušeno/.test(e.message));
  const http = createJev({ apiKey: KEY, fetch: mockFetch({ status: 500, body: null }).fetch });
  await assert.rejects(http(buildRequest(MESSAGE)), (e) => e.kind === 'http' && e.status === 500);
  const bad = createJev({ apiKey: KEY, fetch: mockFetch({ body: { answers: {} } }).fetch });
  await assert.rejects(bad(buildRequest(MESSAGE)), (e) => e.kind === 'invalid');
});

test('api: a response without all five answers is rejected', async () => {
  const classify = createJev({ apiKey: KEY, fetch: mockFetch({ body: { model: 'jev-1.14.0', answers: {}, usage: {} } }).fetch });
  await assert.rejects(classify(buildRequest(MESSAGE)), /neúplnou odpověď/);
});

test('storage: evaluation keeps ids, time, model, exact request and the complete response; source untouched', async () => {
  const { dir, cache } = tmpCacheWithMessage();
  const before = snapshot(dir);
  const { fetch } = mockFetch();
  const classify = createJev({ apiKey: KEY, fetch });

  const rec = await evaluateMessage({ cache, classify, corpusId: 'cache-1', account: MESSAGE.account, id: MESSAGE.id });
  const raw = fs.readFileSync(path.join(dir, rec.file), 'utf8');
  const stored = JSON.parse(raw);
  assert.equal(stored.corpusId, 'cache-1');
  assert.equal(stored.account, MESSAGE.account);
  assert.equal(stored.id, MESSAGE.id);
  assert.ok(!Number.isNaN(Date.parse(stored.evaluatedAt)));
  assert.equal(stored.requestedModel, 'jev-1.14.0');
  assert.equal(stored.model, 'jev-1.14.0');
  assert.deepEqual(stored.request, buildRequest(MESSAGE));
  assert.deepEqual(stored.response, fakeResponse(buildRequest(MESSAGE)));
  assert.ok(!raw.includes(KEY), 'the API key is never stored');
  assert.ok(rec.file.startsWith(`jev${path.sep}`), 'stored apart from messages and manifest');

  assert.deepEqual(snapshot(dir), before, 'message files and manifest are unchanged');
});

test('storage: a repeated evaluation adds a file and never overwrites the previous one', async () => {
  const { dir, cache } = tmpCacheWithMessage();
  const first = await evaluateMessage({ cache, classify: createJev({ apiKey: KEY, fetch: mockFetch().fetch }), corpusId: 'cache-1', account: MESSAGE.account, id: MESSAGE.id });
  const firstRaw = fs.readFileSync(path.join(dir, first.file), 'utf8');
  const second = await evaluateMessage({
    cache,
    classify: async (req) => fakeResponse(req, 'jev-1.14.1'),
    corpusId: 'cache-1',
    account: MESSAGE.account,
    id: MESSAGE.id,
  });
  assert.notEqual(first.file, second.file);
  assert.equal(fs.readFileSync(path.join(dir, first.file), 'utf8'), firstRaw);
  const latest = cache.latestEvaluation(MESSAGE.account, MESSAGE.id);
  assert.equal(latest.count, 2);
  assert.equal(latest.evaluation.model, 'jev-1.14.1');
  assert.equal(cache.latestEvaluation(MESSAGE.account, 'other'), null);
});

test('storage: a failed call stores nothing', async () => {
  const { dir, cache } = tmpCacheWithMessage();
  const classify = createJev({ apiKey: KEY, fetch: mockFetch({ status: 529, body: { detail: 'overloaded' } }).fetch });
  await assert.rejects(evaluateMessage({ cache, classify, corpusId: 'cache-1', account: MESSAGE.account, id: MESSAGE.id }), /HTTP 529/);
  assert.equal(cache.latestEvaluation(MESSAGE.account, MESSAGE.id), null);
  assert.ok(!fs.existsSync(path.join(dir, 'jev', 'a%40x.cz', 'm1')) || fs.readdirSync(path.join(dir, 'jev', 'a%40x.cz', 'm1')).length === 0);
});

test('batch: re-evaluates the shown messages (keeping old results), skips in-flight ones, continues after an error', async () => {
  const { dir, cache } = tmpCacheWithMessage();
  for (const id of ['m2', 'm3', 'm4']) cache.writeMessage({ ...MESSAGE, id });
  const before = snapshot(dir);
  await evaluateMessage({ cache, classify: async (req) => fakeResponse(req), corpusId: 'cache-1', account: MESSAGE.account, id: 'm1' });

  let calls = 0;
  const classify = async (req) => {
    calls++;
    if (req.state.subject === 'FAIL') throw new JevError('Jev: HTTP 429 – překročen limit požadavků, zkuste to později', 429);
    return fakeResponse(req);
  };
  cache.writeMessage({ ...MESSAGE, id: 'm4', subject: 'FAIL' });
  const inFlight = new Set([`${MESSAGE.account}/m3`]); // being evaluated from the detail right now
  const progress = [];
  const items = ['m1', 'm2', 'm3', 'm4'].map((id) => ({ account: MESSAGE.account, id }));
  const r = await evaluateMany({ cache, classify, corpusId: 'cache-1', items, inFlight, onProgress: (done) => progress.push(done) });

  assert.deepEqual({ evaluated: r.evaluated, skipped: r.skipped, errors: r.errors }, { evaluated: 2, skipped: 1, errors: 1 });
  assert.match(r.lastError, /HTTP 429/);
  assert.equal(calls, 3); // m1 (again), m2 and the failing m4
  assert.deepEqual(progress.sort(), [1, 2, 3, 4]);
  assert.equal(cache.latestEvaluation(MESSAGE.account, 'm1').count, 2); // re-evaluated, the first result kept
  assert.equal(cache.latestEvaluation(MESSAGE.account, 'm2').count, 1);
  assert.equal(cache.latestEvaluation(MESSAGE.account, 'm3'), null);
  assert.equal(cache.latestEvaluation(MESSAGE.account, 'm4'), null); // failure stores nothing
  assert.deepEqual([...inFlight], [`${MESSAGE.account}/m3`]); // batch cleaned up after itself

  // a second click re-evaluates the whole page again
  const again = await evaluateMany({ cache, classify: async (req) => fakeResponse(req), corpusId: 'cache-1', items });
  assert.deepEqual({ evaluated: again.evaluated, skipped: again.skipped }, { evaluated: 4, skipped: 0 });
  assert.equal(cache.latestEvaluation(MESSAGE.account, 'm1').count, 3);
  const after = snapshot(dir);
  delete after[path.join('messages', 'a%40x.cz', 'm4.json')]; // rewritten by this test itself above
  delete before[path.join('messages', 'a%40x.cz', 'm4.json')];
  assert.deepEqual(after, before, 'messages and manifest untouched by the batch');
});

test('list summary: chosen value and confidence of each dimension', () => {
  const response = fakeResponse(buildRequest(MESSAGE));
  const s = summarize({ response });
  assert.deepEqual(Object.keys(s), DIMENSIONS.map((d) => d.key));
  assert.deepEqual(s.message_type, { choice: 'Autentizace', confidence: 0.6 });
  assert.equal(summarize(undefined), null);
});
