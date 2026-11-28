import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import { createStore } from './store.js';
import { createGmail } from './gmail.js';
import { runCorpus, persistableRun, cacheSource } from './run.js';
import { createCache, scanWindow, downloadCorpus } from './cache.js';
import { maskUrls } from './mask.js';
import { techError } from './util.js';
import { BATCH_MAX, DIMENSIONS, JevError, createJev, evaluateMany, evaluateMessage, summarize } from './jev.js';

const store = createStore(config.dataDir);
const gmail = createGmail(config, store);
const cache = createCache(config.cacheDir);
const classify = config.typesafeApiKey ? createJev({ apiKey: config.typesafeApiKey }) : null;
const app = express();

// One background job at a time (cache scan, download or a masking run); progress is polled by the UI.
let job = null;
const runs = new Map(); // corpusId -> last run (in memory incl. sender/subject)

function startJob(kind, target, work) {
  if (job?.status === 'running') return false;
  job = { kind, target, status: 'running', done: 0, total: null, startedAt: new Date().toISOString() };
  const current = job;
  work(current)
    .then(() => (current.status = 'done'))
    .catch((e) => {
      current.status = 'error';
      current.error = e instanceof Error && !e.response ? e.message : techError(e);
    });
  return true;
}

// Reject requests whose Host is not loopback (DNS rebinding) and add a strict CSP:
// message text is only ever rendered as text and nothing external is loaded.
const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]'].map((h) => `${h}:${config.port}`));
app.use((req, res, next) => {
  if (!allowedHosts.has(req.headers.host)) return res.status(403).send('Forbidden host');
  res.set('Content-Security-Policy', "default-src 'self'; img-src 'none'; object-src 'none'; frame-ancestors 'none'");
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
// State-changing calls require a JSON body; other sites cannot send that cross-origin without a preflight.
app.use('/api', (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
  next();
});
app.use(express.json());
app.use(express.static(path.resolve('public')));

// --- OAuth -----------------------------------------------------------------
app.get('/auth/google', (req, res) => {
  if (!gmail.configured) return res.status(500).type('text').send('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set (see README).');
  res.redirect(gmail.authUrl(typeof req.query.hint === 'string' ? req.query.hint : undefined));
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    const email = await gmail.handleCallback(req.query);
    res.redirect(`/?connected=${encodeURIComponent(email)}`);
  } catch (e) {
    res.status(400).type('text').send(`Authorization failed: ${e.response ? techError(e) : e.message}`);
  }
});

// --- API -------------------------------------------------------------------
const accountsView = () => gmail.accountIds().map((email) => ({ email, status: gmail.statusOf(email) }));

// The only corpus is the current cache (.cache/manifest.json). Runs and message detail
// read exclusively from the cache; Gmail is used only by the scan and the download.
const corpusMeta = ({ messages, errors, candidates, ...meta }) => ({ ...meta, errorCount: errors?.length });
const corpusMetaOrNull = (c) => (c ? corpusMeta(c) : null);
// scan.json can hold tens of thousands of candidates; keep only its metadata in memory.
let scanMeta = corpusMetaOrNull(cache.readScan());

app.get('/api/state', (req, res) => {
  res.json({
    configured: gmail.configured,
    redirectUri: config.redirectUri,
    accounts: accountsView(),
    cacheDays: config.cacheDays,
    cacheLimit: config.cacheLimit,
    scan: scanMeta,
    corpus: corpusMetaOrNull(cache.readManifest()),
    jevConfigured: Boolean(classify),
    job,
  });
});

app.post('/api/accounts/check', async (req, res) => {
  await Promise.all(gmail.accountIds().map((e) => gmail.checkAccount(e)));
  res.json(accountsView());
});

// Step 2: count inbound mail of the last N days, or of the last 48 hours with
// { hours: 48 } (window fixed when the job starts).
const SCAN_HOURS = [48];
app.post('/api/cache/scan', (req, res) => {
  const hours = req.body?.hours;
  if (hours !== undefined && !SCAN_HOURS.includes(hours)) return res.status(400).json({ error: `hours must be one of ${SCAN_HOURS}` });
  const started = startJob('scan', null, async (j) => {
    const perAccount = {};
    const scan = await scanWindow(gmail, cache, {
      days: config.cacheDays,
      hours,
      limit: config.cacheLimit,
      onProgress: (account, n) => {
        perAccount[account] = n;
        j.done = Object.values(perAccount).reduce((a, b) => a + b, 0);
        j.perAccount = { ...perAccount };
      },
    });
    scanMeta = corpusMeta(scan);
    j.target = scan.id;
    j.total = scan.total;
  });
  res.status(started ? 202 : 409).json({ started });
});

// Step 3: download the newest `cacheLimit` messages of the saved scan into .cache/.
app.post('/api/cache/download', (req, res) => {
  const scan = cache.readScan();
  if (!scan) return res.status(404).json({ error: 'No scan yet' });
  const started = startJob('download', scan.id, async (j) => {
    j.total = scan.toDownload;
    const manifest = await downloadCorpus(gmail, cache, { onProgress: (done) => (j.done = done) });
    j.target = manifest.id;
  });
  res.status(started ? 202 : 409).json({ started });
});

// Last run of the current corpus. A stored run holds no text; sender and subject
// come back from the cache after a restart.
function loadRun(corpus) {
  if (!runs.has(corpus.id)) {
    const stored = store.readRun(corpus.id);
    if (!stored) return null;
    stored.results = stored.results.map((r) => {
      const c = r.status !== 'error' ? cache.readMessage(r.account, r.id) : null;
      return c ? { ...r, from: c.from, subject: c.subject } : r;
    });
    runs.set(corpus.id, stored);
  }
  return runs.get(corpus.id);
}

app.post('/api/run', (req, res) => {
  const corpus = cache.readManifest();
  if (!corpus) return res.status(404).json({ error: 'Cache is empty' });
  const started = startJob('run', corpus.id, async (j) => {
    j.total = corpus.count;
    const run = await runCorpus(cacheSource(cache), corpus, { onProgress: (done) => (j.done = done) });
    store.writeRun(corpus.id, persistableRun(run));
    runs.set(corpus.id, run);
  });
  res.status(started ? 202 : 409).json({ started });
});

// Case-insensitive substring search in the ORIGINAL (unmasked) sender, subject and body.
function matchesQuery(r, q) {
  const texts = [r.from, r.subject];
  if (r.status !== 'error') texts.push(cache.readMessage(r.account, r.id)?.body);
  return texts.some((t) => typeof t === 'string' && t.toLocaleLowerCase('cs').includes(q));
}

app.get('/api/run', (req, res) => {
  const corpus = cache.readManifest();
  const run = corpus && loadRun(corpus);
  if (!run) return res.json(null);
  const filter = ['changed', 'unchanged', 'error'].includes(req.query.filter) ? req.query.filter : null;
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLocaleLowerCase('cs') : '';
  let items = filter ? run.results.filter((r) => r.status === filter) : run.results;
  if (q) items = items.filter((r) => matchesQuery(r, q));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const limit = Math.min(500, Number(req.query.limit) || 100);
  res.json({
    corpusId: run.corpusId,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    stats: run.stats,
    total: items.length,
    dimensions: DIMENSIONS.map(({ key, label }) => ({ key, label })),
    // latest Jev result per shown message (choice + confidence of each dimension), read from .cache/jev/
    items: items.slice(offset, offset + limit).map((r) => ({ ...r, jev: summarize(cache.latestEvaluation(r.account, r.id)?.evaluation) })),
  });
});

const inCorpus = (corpus, account, id) =>
  typeof account === 'string' && typeof id === 'string' && corpus?.messages.some((x) => x.account === account && x.id === id);

// Detail: only messages of the current corpus, read from the cache.
app.get('/api/message', async (req, res) => {
  const { account, id } = req.query;
  if (typeof account !== 'string' || typeof id !== 'string') return res.status(400).json({ error: 'account and id required' });
  const corpus = cache.readManifest();
  if (!inCorpus(corpus, account, id)) return res.status(404).json({ error: 'not in cache corpus' });
  try {
    const c = await cacheSource(cache)({ account, id });
    // the cache keeps the received date (internalDate), not the Date header
    res.json({ date: c.receivedAt, from: c.from, subject: maskUrls(c.subject), body: maskUrls(c.body) });
  } catch (e) {
    res.status(500).json({ error: techError(e) });
  }
});

// --- Jev L0 (Test 2): one message per explicit click, never in bulk ------------
// The browser gets the answers only; the stored file in .cache/jev/ keeps request and full response.
const jevView = (latest) => ({
  dimensions: DIMENSIONS.map(({ key, label }) => ({ key, label })),
  count: latest?.count ?? 0,
  evaluation: latest && {
    evaluatedAt: latest.evaluation.evaluatedAt,
    model: latest.evaluation.model,
    answers: latest.evaluation.response.answers,
    usage: latest.evaluation.response.usage,
  },
});

app.get('/api/jev', (req, res) => {
  const { account, id } = req.query;
  if (!inCorpus(cache.readManifest(), account, id)) return res.status(404).json({ error: 'not in cache corpus' });
  res.json(jevView(cache.latestEvaluation(account, id)));
});

const jevInFlight = new Set(); // account/id currently being evaluated (double click, batch)
app.post('/api/jev', async (req, res) => {
  const { account, id } = req.body ?? {};
  const corpus = cache.readManifest();
  if (!inCorpus(corpus, account, id)) return res.status(404).json({ error: 'not in cache corpus' });
  if (!classify) return res.status(503).json({ error: 'Jev není nakonfigurován: nastavte TYPESAFE_API_KEY v .env a restartujte server.' });
  const key = `${account}/${id}`;
  if (jevInFlight.has(key)) return res.status(409).json({ error: 'Vyhodnocení této zprávy už probíhá.' });
  jevInFlight.add(key);
  try {
    await evaluateMessage({ cache, classify, corpusId: corpus.id, account, id });
    res.json(jevView(cache.latestEvaluation(account, id)));
  } catch (e) {
    // JevError messages hold only status codes and API error text, never message content.
    res.status(502).json({ error: e instanceof JevError ? e.message : techError(e) });
  } finally {
    jevInFlight.delete(key);
  }
});

// "Vyhodnotit zobrazené": the messages of the shown list page (max BATCH_MAX), as a background job.
// Only on an explicit click; already evaluated messages are skipped.
app.post('/api/jev/batch', (req, res) => {
  const corpus = cache.readManifest();
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length || items.length > BATCH_MAX) return res.status(400).json({ error: `1–${BATCH_MAX} zpráv` });
  if (!items.every((m) => inCorpus(corpus, m?.account, m?.id))) return res.status(404).json({ error: 'not in cache corpus' });
  if (!classify) return res.status(503).json({ error: 'Jev není nakonfigurován: nastavte TYPESAFE_API_KEY v .env a restartujte server.' });
  const list = items.map(({ account, id }) => ({ account, id }));
  const started = startJob('jev', corpus.id, async (j) => {
    j.total = list.length;
    const r = await evaluateMany({
      cache, classify, corpusId: corpus.id, items: list, inFlight: jevInFlight,
      onProgress: (done, out) => Object.assign(j, { done }, out),
    });
    Object.assign(j, r);
  });
  res.status(started ? 202 : 409).json({ started });
});

app.listen(config.port, config.host, (err) => {
  // Express 5 passes listen errors (e.g. EADDRINUSE) here instead of throwing.
  if (err) {
    console.error(`Cannot listen on ${config.host}:${config.port}: ${err.code || err.message}`);
    process.exit(1);
  }
  console.log(`ReMail test listening on http://${config.host === '::1' ? '[::1]' : config.host}:${config.port}`);
  console.log(`OAuth redirect URI: ${config.redirectUri}${gmail.configured ? '' : '  (Google OAuth not configured yet)'}`);
});
