import fs from 'node:fs';
import path from 'node:path';
import { jsonFiles } from './store.js';
import { messageFields, TEXT_EXTRACTION_VERSION } from './message.js';
import { mapLimit, techError } from './util.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const EXCLUDED_LABELS = ['SENT', 'DRAFT', 'SPAM', 'TRASH'];
// User 2026-11-22: the user's own newsletter digests ("Souhrn newsletterů YYYY-MM-DD") are not part of the corpus.
const EXCLUDED_SUBJECT = /^Souhrn newsletterů \d{4}-\d{2}-\d{2}$/;
export const isExcludedSubject = (subject) => EXCLUDED_SUBJECT.test(String(subject ?? '').trim());
const subjectOf = (meta) => (meta.payload?.headers || []).find((h) => h.name.toLowerCase() === 'subject')?.value ?? '';

// Selection rule for one message (metadata: labels, internalDate, Subject): inbound regardless of
// archive, label or read state; never SENT, DRAFT, SPAM, TRASH or the user's own digests; and
// from <= internalDate <= cutoff. The engine uses it with an open window ({from: 0, cutoff: Infinity}).
export function isInboundCandidate(meta, { from, cutoff }) {
  const date = Number(meta.internalDate);
  if (!Number.isFinite(date) || date > cutoff || date < from) return false;
  if ((meta.labelIds || []).some((l) => EXCLUDED_LABELS.includes(l))) return false;
  return !isExcludedSubject(subjectOf(meta));
}
const PER_ACCOUNT_CONCURRENCY = 5; // request rate itself is paced in gmail.js
const DOWNLOAD_CONCURRENCY = 8;

// All inbound messages of one account with from <= internalDate <= cutoff, regardless of
// archive, label or read state. Spam and Trash are excluded by messages.list by default;
// the label and date filter below is authoritative, the query only avoids fetching obvious
// non-candidates (after:/before: are widened by a second so their inclusivity does not matter).
// Every listed message is checked with messages.get (metadata: labels, date, Subject): the count is exact,
// not an estimate. Messages with an excluded subject (newsletter digests) are never candidates.
// Optional `skip(id)`: ids it returns true for are not fetched (getMetadata) and not returned
// (the engine skips messages it already stores).
export async function collectAccount(gmail, account, { cutoff, from, onProgress, skip }) {
  const q = `-in:sent -in:drafts after:${Math.floor(from / 1000) - 1} before:${Math.floor(cutoff / 1000) + 1}`;
  const inbound = [];
  let pageToken;
  do {
    const page = await gmail.listIds(account, q, pageToken);
    const ids = skip ? page.ids.filter((id) => !skip(id)) : page.ids;
    const metas = await mapLimit(ids, PER_ACCOUNT_CONCURRENCY, (id) =>
      gmail.getMetadata(account, id).catch((e) => {
        if (e?.response?.status === 404 || e?.status === 404) return null; // deleted meanwhile
        throw new Error(`${account}: message ${id}: ${techError(e)}`);
      }),
    );
    for (const meta of metas) {
      if (!meta || !isInboundCandidate(meta, { from, cutoff })) continue;
      inbound.push({ account, id: meta.id, internalDate: Number(meta.internalDate) });
    }
    onProgress?.(account, inbound.length);
    pageToken = page.nextPageToken;
  } while (pageToken);
  return inbound;
}

const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0); // locale-independent

// Newest first; ties broken by account, then message id (stable and reproducible).
// Text extraction rules a cached message was converted with. Records written before the field
// existed (T5) were converted by version 1; they are never rewritten.
export const textExtractionVersionOf = (message) => message?.textExtractionVersion ?? 1;

export function compareMessages(a, b) {
  return b.internalDate - a.internalDate || cmp(a.account, b.account) || cmp(a.id, b.id);
}

// Path component for an account or message id. encodeURIComponent removes separators;
// a leading dot is escaped too, so "." and ".." can never point outside the cache.
const safeName = (s) => encodeURIComponent(String(s)).replace(/^\./, '%2E');

// Local message cache (git-ignored). Unlike data/, it holds message TEXT:
//   scan.json            step 2: fixed window + candidate ids (no text)
//   manifest.json        step 3: the downloaded corpus (ids, counts, errors; no text)
//   messages/<account>/<id>.json   one message: ids, received date, from, subject, plain body,
//                                  textExtractionVersion (missing = 1)
// One file per (account, id) makes repeated downloads idempotent: an existing file is never fetched again.
export function createCache(dir) {
  fs.mkdirSync(path.join(dir, 'messages'), { recursive: true });
  const { readJson, writeJson } = jsonFiles(dir);
  const msgName = (account, id) => path.join('messages', safeName(account), `${safeName(id)}.json`);

  return {
    dir,
    readScan: () => readJson('scan.json', null),
    writeScan: (scan) => writeJson('scan.json', scan),
    readManifest: () => readJson('manifest.json', null),
    writeManifest: (manifest) => writeJson('manifest.json', manifest),

    hasMessage: (account, id) => fs.existsSync(path.join(dir, msgName(account, id))),
    readMessage: (account, id) => readJson(msgName(account, id), null),
    writeMessage(m) {
      fs.mkdirSync(path.join(dir, 'messages', safeName(m.account)), { recursive: true });
      writeJson(msgName(m.account, m.id), m);
    },

    // Jev evaluations, separate from messages and manifest: jev/<account>/<id>/<0001>.json.
    // Every evaluation is a new file; exclusive create ('wx') makes overwriting impossible.
    writeEvaluation(e) {
      const d = path.join(dir, 'jev', safeName(e.account), safeName(e.id));
      fs.mkdirSync(d, { recursive: true });
      for (let n = fs.readdirSync(d).length + 1; ; n++) {
        const name = `${String(n).padStart(4, '0')}.json`;
        try {
          fs.writeFileSync(path.join(d, name), JSON.stringify(e, null, 2), { flag: 'wx', mode: 0o600 });
          return path.join('jev', safeName(e.account), safeName(e.id), name);
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
        }
      }
    },
    // Newest evaluation of a message (or null) and how many exist.
    latestEvaluation(account, id) {
      const rel = path.join('jev', safeName(account), safeName(id));
      let names = [];
      try {
        names = fs.readdirSync(path.join(dir, rel)).filter((f) => /^\d+\.json$/.test(f)).sort();
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (!names.length) return null;
      return { count: names.length, evaluation: readJson(path.join(rel, names.at(-1)), null) };
    },
  };
}

const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, ''); // 20261121T101500Z

// Step 2: counts inbound messages of the last `days` days in every account. The window is
// fixed here, before the first request, and saved with the exact candidate list, so step 3
// downloads from the same boundary without listing Gmail again. Any account or message failure
// (except a message deleted meanwhile) aborts the scan, so an incomplete count is never saved.
// `hours`, when given, replaces `days` (short window, e.g. the last 48 hours).
export async function scanWindow(gmail, cache, { days, hours, limit, now = Date.now(), onProgress }) {
  const accounts = gmail.accountIds();
  if (accounts.length === 0) throw new Error('No connected accounts');
  if (hours) days = hours / 24;
  const cutoff = now;
  const from = now - days * DAY_MS;
  const perAccountList = await Promise.all(accounts.map((a) => collectAccount(gmail, a, { cutoff, from, onProgress })));
  const candidates = perAccountList.flat().sort(compareMessages);
  const scan = {
    id: `scan-${stamp(now)}`,
    createdAt: new Date().toISOString(),
    days,
    ...(hours ? { hours } : {}),
    from: new Date(from).toISOString(),
    fromMs: from,
    cutoff: new Date(cutoff).toISOString(),
    cutoffMs: cutoff,
    limit,
    accounts,
    found: Object.fromEntries(accounts.map((a, i) => [a, perAccountList[i].length])),
    total: candidates.length,
    toDownload: Math.min(candidates.length, limit),
    candidates, // newest first: account, id, internalDate
  };
  cache.writeScan(scan);
  return scan;
}

// Only the fields the corpus needs; no labels, read state, HTML or attachments.
function cacheEntry(m, fields) {
  return {
    account: m.account,
    id: m.id,
    internalDate: m.internalDate,
    receivedAt: new Date(m.internalDate).toISOString(),
    from: fields.from,
    subject: fields.subject,
    body: fields.body, // plain text BEFORE any masking
    textExtractionVersion: TEXT_EXTRACTION_VERSION,
  };
}

// Step 3: downloads the `limit` newest candidates of the saved scan (global, no per-account
// quotas). Messages already in the cache are not fetched again. A failing message is recorded
// in the manifest and the download continues; re-running the step retries only those.
export async function downloadCorpus(gmail, cache, { onProgress } = {}) {
  const scan = cache.readScan();
  if (!scan) throw new Error('No scan yet: run step 2 first');
  const selected = scan.candidates.slice(0, scan.limit);
  let done = 0;
  const results = await mapLimit(selected, DOWNLOAD_CONCURRENCY, async (m) => {
    let r;
    if (cache.hasMessage(m.account, m.id)) r = { ...m, status: 'cached' };
    else {
      try {
        const fields = messageFields(await gmail.getFull(m.account, m.id));
        if (isExcludedSubject(fields.subject)) r = { ...m, status: 'excluded' }; // scan made before the subject rule
        else {
          cache.writeMessage(cacheEntry(m, fields));
          r = { ...m, status: 'downloaded' };
        }
      } catch (e) {
        r = { ...m, status: 'error', error: techError(e) };
      }
    }
    onProgress?.(++done, selected.length);
    return r;
  });

  const ok = results.filter((r) => r.status === 'downloaded' || r.status === 'cached');
  const manifest = {
    id: scan.id.replace(/^scan-/, 'cache-'),
    kind: 'cache',
    scanId: scan.id,
    createdAt: new Date().toISOString(),
    days: scan.days,
    from: scan.from,
    cutoff: scan.cutoff,
    limit: scan.limit,
    accounts: scan.accounts,
    found: scan.found,
    foundTotal: scan.total,
    selected: selected.length,
    count: ok.length,
    downloaded: ok.filter((r) => r.status === 'downloaded').length,
    alreadyCached: ok.filter((r) => r.status === 'cached').length,
    excluded: results.filter((r) => r.status === 'excluded').length,
    errors: results.filter((r) => r.status === 'error').map(({ account, id, error }) => ({ account, id, error })),
    messages: ok.map(({ account, id, internalDate }) => ({ account, id, internalDate })),
  };
  cache.writeManifest(manifest);
  return manifest;
}
