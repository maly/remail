import { maskUrls } from './mask.js';
import { mapLimit, techError } from './util.js';

const RUN_CONCURRENCY = 8;

// Text source of a run: { from, subject, body } of one manifest entry, read from the cache only.
export const cacheSource = (cache) => async (m) => {
  const c = cache.readMessage(m.account, m.id);
  if (!c) throw Object.assign(new Error('message not in cache'), { reason: 'not_cached' });
  return c;
};

// Loads and masks one message. Sender and subject are kept for browsing,
// in memory only: persistableRun() strips them before anything is written to disk.
export async function processMessage(load, m) {
  try {
    const f = await load(m);
    const urls = maskUrls(f.subject).count + maskUrls(f.body).count;
    return { ...m, status: urls > 0 ? 'changed' : 'unchanged', urls, from: f.from, subject: f.subject };
  } catch (e) {
    return { ...m, status: 'error', urls: 0, error: techError(e) };
  }
}

// The stored run holds ids, status, counts and technical errors only — no message text.
export function persistableRun(run) {
  return { ...run, results: run.results.map(({ from, subject, ...r }) => r) };
}

export function computeStats(results) {
  const empty = () => ({ processed: 0, changed: 0, unchanged: 0, errors: 0, urls: 0 });
  const total = empty();
  const perAccount = {};
  for (const r of results) {
    for (const s of [total, (perAccount[r.account] ??= empty())]) {
      s.processed++;
      s.urls += r.urls;
      if (r.status === 'changed') s.changed++;
      else if (r.status === 'unchanged') s.unchanged++;
      else s.errors++;
    }
  }
  return { ...total, perAccount };
}

export async function runCorpus(load, corpus, { onProgress } = {}) {
  const startedAt = new Date().toISOString();
  let done = 0;
  const results = await mapLimit(corpus.messages, RUN_CONCURRENCY, async (m) => {
    const r = await processMessage(load, m);
    onProgress?.(++done, corpus.messages.length);
    return r;
  });
  return { corpusId: corpus.id, startedAt, finishedAt: new Date().toISOString(), stats: computeStats(results), results };
}
