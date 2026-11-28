import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCache, scanWindow, downloadCorpus, isExcludedSubject, textExtractionVersionOf } from '../src/cache.js';
import { runCorpus, cacheSource, persistableRun } from '../src/run.js';
import { createStore } from '../src/store.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

// Fake Gmail: per account a newest-first list of { id, internalDate, labelIds, subject, body, html }.
function fakeGmail(mailboxes, { pageSize = 2, failFull = {}, failMetadata = {} } = {}) {
  const calls = { list: [], full: [] };
  const find = (account, id) => mailboxes[account].find((x) => x.id === id);
  return {
    calls,
    accountIds: () => Object.keys(mailboxes).sort(),
    async listIds(account, q, pageToken) {
      calls.list.push(q);
      const start = Number(pageToken || 0);
      const ids = mailboxes[account].slice(start, start + pageSize).map((m) => m.id);
      return { ids, nextPageToken: start + pageSize < mailboxes[account].length ? String(start + pageSize) : undefined };
    },
    async getMetadata(account, id) {
      if (failMetadata[id]) throw failMetadata[id];
      const m = find(account, id);
      return { id, internalDate: String(m.internalDate), labelIds: m.labelIds, payload: { headers: [{ name: 'Subject', value: m.subject || '' }] } };
    },
    async getFull(account, id) {
      calls.full.push(`${account}/${id}`);
      if (failFull[id]) throw failFull[id];
      const m = find(account, id);
      return {
        id,
        internalDate: String(m.internalDate),
        labelIds: m.labelIds,
        payload: {
          mimeType: m.html ? 'text/html' : 'text/plain',
          headers: [{ name: 'Subject', value: m.subject || '' }, { name: 'From', value: 'Odesílatel <o@x.cz>' }],
          body: { data: Buffer.from(m.html || m.body || '').toString('base64url') },
        },
      };
    },
  };
}

const msg = (id, internalDate, extra = {}) => ({ id, internalDate, labelIds: ['INBOX', 'UNREAD'], ...extra });
const tmpCache = () => createCache(fs.mkdtempSync(path.join(os.tmpdir(), 'remail-cache-')));

test('scan: counts every inbound message in the window exactly, uncapped by the limit', async () => {
  const g = fakeGmail({
    'a@x.cz': [msg('future', NOW + 1), msg('a1', NOW), msg('a2', NOW - 10 * DAY), msg('sent', NOW - DAY, { labelIds: ['SENT'] }), msg('a3', NOW - 45 * DAY), msg('old', NOW - 45 * DAY - 1)],
    'b@x.cz': [msg('b1', NOW - 2 * DAY), msg('b2', NOW - 3 * DAY), msg('b3', NOW - 4 * DAY)],
  });
  const cache = tmpCache();
  const scan = await scanWindow(g, cache, { days: 45, limit: 2, now: NOW });
  assert.deepEqual(scan.found, { 'a@x.cz': 3, 'b@x.cz': 3 });
  assert.equal(scan.total, 6); // real count, not capped at the limit
  assert.equal(scan.toDownload, 2);
  assert.equal(scan.fromMs, NOW - 45 * DAY);
  assert.equal(scan.cutoffMs, NOW);
  assert.match(g.calls.list[0], new RegExp(`after:${(NOW - 45 * DAY) / 1000 - 1} before:${NOW / 1000 + 1}$`));
  assert.deepEqual(scan.candidates.map((m) => m.id), ['a1', 'b1', 'b2', 'b3', 'a2', 'a3']);
  assert.deepEqual(cache.readScan(), scan); // persisted for step 3
});

test('scan: an hours window (48 h) replaces the days window', async () => {
  const H = DAY / 24;
  const g = fakeGmail({ 'a@x.cz': [msg('a1', NOW - H), msg('a2', NOW - 48 * H), msg('old', NOW - 48 * H - 1)] });
  const scan = await scanWindow(g, tmpCache(), { days: 90, hours: 48, limit: 10, now: NOW });
  assert.equal(scan.hours, 48);
  assert.equal(scan.days, 2);
  assert.equal(scan.fromMs, NOW - 48 * H);
  assert.deepEqual(scan.candidates.map((m) => m.id), ['a1', 'a2']);
});

test('download: newest N globally, only required fields, original text before masking', async () => {
  const boxes = {
    'a@x.cz': [msg('a1', NOW, { subject: 'Viz https://a.cz', html: '<p>Klikni <a href="https://t.cz/x">sem</a> nebo www.b.cz</p>' }), msg('a2', NOW - 5 * DAY)],
    'b@x.cz': [msg('b1', NOW - DAY, { body: 'tělo b1' })],
  };
  const g = fakeGmail(boxes);
  const cache = tmpCache();
  await scanWindow(g, cache, { days: 45, limit: 2, now: NOW });
  const manifest = await downloadCorpus(g, cache);

  assert.deepEqual(manifest.messages.map((m) => m.id), ['a1', 'b1']); // no per-account quota
  assert.equal(manifest.foundTotal, 3);
  assert.equal(manifest.count, 2);
  assert.deepEqual(cache.readMessage('a@x.cz', 'a1'), {
    account: 'a@x.cz',
    id: 'a1',
    internalDate: NOW,
    receivedAt: new Date(NOW).toISOString(),
    from: 'Odesílatel <o@x.cz>',
    subject: 'Viz https://a.cz',
    body: 'Klikni sem nebo www.b.cz', // readable text, unmasked; no href, no HTML
    textExtractionVersion: 2,
  });
  assert.equal(cache.readMessage('a@x.cz', 'a2'), null);
  assert.deepEqual(cache.readManifest(), manifest);
  assert.doesNotMatch(JSON.stringify(manifest), /Viz|tělo|INBOX|UNREAD/);
});

test('download: a repeated download fetches nothing already cached and does not duplicate', async () => {
  const g = fakeGmail({ 'a@x.cz': [msg('a1', NOW), msg('a2', NOW - DAY)] });
  const cache = tmpCache();
  await scanWindow(g, cache, { days: 45, limit: 10, now: NOW });
  await downloadCorpus(g, cache);
  assert.equal(g.calls.full.length, 2);

  const again = await downloadCorpus(g, cache);
  assert.equal(g.calls.full.length, 2); // no Gmail request at all
  assert.equal(again.downloaded, 0);
  assert.equal(again.alreadyCached, 2);
  assert.equal(again.messages.length, 2);
  assert.equal(fs.readdirSync(path.join(cache.dir, 'messages', 'a%40x.cz')).length, 2);
});

test('download: a failing message is recorded, the rest continue, a re-run retries only it', async () => {
  const boom = Object.assign(new Error('x'), { response: { status: 500, data: { error: { errors: [{ reason: 'backendError' }] } } } });
  const failFull = { a2: boom };
  const g = fakeGmail({ 'a@x.cz': [msg('a1', NOW), msg('a2', NOW - DAY), msg('a3', NOW - 2 * DAY)] }, { failFull });
  const cache = tmpCache();
  await scanWindow(g, cache, { days: 45, limit: 10, now: NOW });
  const m1 = await downloadCorpus(g, cache);
  assert.deepEqual(m1.errors, [{ account: 'a@x.cz', id: 'a2', error: 'HTTP 500 backendError' }]);
  assert.deepEqual(m1.messages.map((m) => m.id), ['a1', 'a3']);

  delete failFull.a2;
  g.calls.full.length = 0;
  const m2 = await downloadCorpus(g, cache);
  assert.deepEqual(g.calls.full, ['a@x.cz/a2']);
  assert.deepEqual(m2.messages.map((m) => m.id), ['a1', 'a2', 'a3']);
  assert.equal(m2.errors.length, 0);
});

test('masking run over the cache never touches Gmail and keeps the existing stats', async () => {
  const g = fakeGmail({ 'a@x.cz': [msg('a1', NOW, { subject: 'www.a.cz', body: 'https://b.cz a https://c.cz' }), msg('a2', NOW - DAY, { body: 'bez odkazu' })] });
  const cache = tmpCache();
  await scanWindow(g, cache, { days: 45, limit: 10, now: NOW });
  const manifest = await downloadCorpus(g, cache);
  g.getFull = () => assert.fail('Gmail must not be called by a cache run');

  const run = await runCorpus(cacheSource(cache), manifest);
  assert.deepEqual(run.results.map((r) => [r.id, r.status, r.urls]), [['a1', 'changed', 3], ['a2', 'unchanged', 0]]);
  assert.deepEqual(run.stats.perAccount['a@x.cz'], { processed: 2, changed: 1, unchanged: 1, errors: 0, urls: 3 });
  assert.equal(run.corpusId, manifest.id);
});

test('cache paths cannot escape the cache directory', () => {
  const cache = tmpCache();
  cache.writeMessage({ account: '..', id: '../manifest', body: 'x' });
  assert.equal(cache.readManifest(), null);
  assert.deepEqual(fs.readdirSync(path.join(cache.dir, 'messages')), ['%2E.']);
});

test('scan: sent, drafts, spam and trash are excluded; archived and unread are kept', async () => {
  const g = fakeGmail({
    'a@x.cz': [
      msg('sent', NOW - 1, { labelIds: ['SENT'] }),
      msg('draft', NOW - 2, { labelIds: ['DRAFT'] }),
      msg('spam', NOW - 3, { labelIds: ['SPAM'] }),
      msg('trash', NOW - 4, { labelIds: ['TRASH'] }),
      msg('archived', NOW - 5, { labelIds: [] }),
      msg('unread', NOW - 6, { labelIds: ['UNREAD', 'CATEGORY_PROMOTIONS'] }),
    ],
  });
  const scan = await scanWindow(g, tmpCache(), { days: 45, limit: 10, now: NOW });
  assert.deepEqual(scan.candidates.map((m) => m.id), ['archived', 'unread']);
  assert.match(g.calls.list[0], /^-in:sent -in:drafts after:/);
});

test('scan: ties are broken by account and then message id; list order is not trusted', async () => {
  const g = fakeGmail({
    'b@x.cz': [msg('z', NOW - 50), msg('a', NOW - 50), msg('old', NOW - 90), msg('new', NOW - 10)],
    'a@x.cz': [msg('m', NOW - 50)],
  });
  const scan = await scanWindow(g, tmpCache(), { days: 45, limit: 10, now: NOW });
  assert.deepEqual(scan.candidates.map((m) => `${m.account}/${m.id}`), ['b@x.cz/new', 'a@x.cz/m', 'b@x.cz/a', 'b@x.cz/z', 'b@x.cz/old']);
});

test('scan: a deleted message (404) is skipped; other errors abort and save nothing', async () => {
  const notFound = Object.assign(new Error('nf'), { response: { status: 404 } });
  const g1 = fakeGmail({ 'a@x.cz': [msg('a1', NOW), msg('gone', NOW - 1), msg('a2', NOW - 2)] }, { failMetadata: { gone: notFound } });
  assert.deepEqual((await scanWindow(g1, tmpCache(), { days: 45, limit: 10, now: NOW })).candidates.map((m) => m.id), ['a1', 'a2']);

  const boom = Object.assign(new Error('x'), { response: { status: 400, data: { error: 'invalid_grant' } } });
  const g2 = fakeGmail({ 'a@x.cz': [msg('a1', NOW), msg('bad', NOW - 1)] }, { failMetadata: { bad: boom } });
  const cache = tmpCache();
  await assert.rejects(scanWindow(g2, cache, { days: 45, limit: 10, now: NOW }), /invalid_grant/);
  assert.equal(cache.readScan(), null);
});

test('run: a message missing in the cache is an error, the rest continue; stored run has no text', async () => {
  const g = fakeGmail({
    'a@x.cz': [msg('a1', NOW, { subject: 'Viz www.a.cz', body: 'a https://b.cz/x' }), msg('a2', NOW - 1, { subject: 'Bez odkazu', body: 'jan@x.cz' })],
    'b@x.cz': [msg('b1', NOW - 2, { body: 'tajné' })],
  });
  const cache = tmpCache();
  await scanWindow(g, cache, { days: 45, limit: 10, now: NOW });
  const manifest = await downloadCorpus(g, cache);
  fs.rmSync(path.join(cache.dir, 'messages', 'b%40x.cz'), { recursive: true });

  const run = await runCorpus(cacheSource(cache), manifest);
  assert.deepEqual(run.results.map((r) => [r.id, r.status, r.urls]), [['a1', 'changed', 2], ['a2', 'unchanged', 0], ['b1', 'error', 0]]);
  assert.equal(run.results[2].error, 'not_cached');
  assert.equal(run.results[0].subject, 'Viz www.a.cz'); // in memory for browsing
  assert.deepEqual(run.stats.perAccount['b@x.cz'], { processed: 1, changed: 0, unchanged: 0, errors: 1, urls: 0 });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remail-data-'));
  createStore(dataDir).writeRun(manifest.id, persistableRun(run));
  const stored = fs.readFileSync(path.join(dataDir, 'runs', `${manifest.id}.json`), 'utf8');
  assert.doesNotMatch(stored, /Viz|Bez odkazu|b\.cz|jan@|tajné|Odesílatel/);
});

test('excluded subjects: only an exact "Souhrn newsletterů YYYY-MM-DD" subject', () => {
  assert.equal(isExcludedSubject('Souhrn newsletterů 2026-10-05'), true);
  assert.equal(isExcludedSubject('  Souhrn newsletterů 2026-10-05 '), true);
  assert.equal(isExcludedSubject('Re: Souhrn newsletterů 2026-10-05'), false);
  assert.equal(isExcludedSubject('Souhrn newsletterů 2026-10'), false);
  assert.equal(isExcludedSubject('Souhrn newsletterů za týden'), false);
  assert.equal(isExcludedSubject(''), false);
});

test('scan: newsletter digests are excluded before counting, not just before download', async () => {
  const g = fakeGmail({
    'a@x.cz': [msg('a1', NOW), msg('digest', NOW - DAY, { subject: 'Souhrn newsletterů 2026-10-05' }), msg('a2', NOW - 2 * DAY, { subject: 'Re: Souhrn newsletterů 2026-10-05' })],
  });
  const scan = await scanWindow(g, tmpCache(), { days: 45, limit: 10, now: NOW });
  assert.deepEqual(scan.candidates.map((m) => m.id), ['a1', 'a2']);
  assert.equal(scan.total, 2);
  assert.deepEqual(scan.found, { 'a@x.cz': 2 });
});

test('download: a digest left in an older scan is skipped, not cached, and reported', async () => {
  const boxes = { 'a@x.cz': [msg('a1', NOW, { body: 'x' }), msg('digest', NOW - DAY, { subject: 'Souhrn newsletterů 2026-10-05', body: 'y' })] };
  const g = fakeGmail(boxes);
  const cache = tmpCache();
  await scanWindow(fakeGmail({ 'a@x.cz': boxes['a@x.cz'].map((m) => ({ ...m, subject: '' })) }), cache, { days: 45, limit: 10, now: NOW });
  const manifest = await downloadCorpus(g, cache);
  assert.deepEqual(manifest.messages.map((m) => m.id), ['a1']);
  assert.equal(manifest.excluded, 1);
  assert.equal(manifest.count, 1);
  assert.equal(cache.hasMessage('a@x.cz', 'digest'), false);
});

test('text extraction version: records without the field are version 1, new records are version 2', () => {
  assert.equal(textExtractionVersionOf({ account: 'a@x.cz', id: 'old', body: 'x' }), 1);
  assert.equal(textExtractionVersionOf({ account: 'a@x.cz', id: 'new', body: 'x', textExtractionVersion: 2 }), 2);
  assert.equal(textExtractionVersionOf(null), 1);
});

test('mixed cache: a version 1 record is never rewritten, new downloads get version 2, both are usable', async () => {
  const g = fakeGmail({ 'a@x.cz': [msg('a1', NOW, { body: 'nový https://n.cz' }), msg('a2', NOW - DAY)] });
  const cache = tmpCache();
  await scanWindow(g, cache, { days: 45, limit: 10, now: NOW });
  // Historical record written before T5: no textExtractionVersion.
  const v1 = { account: 'a@x.cz', id: 'a2', internalDate: NOW - DAY, receivedAt: new Date(NOW - DAY).toISOString(), from: 'X <x@x.cz>', subject: 'Starý', body: 'starý text https://s.cz' };
  cache.writeMessage(v1);
  const file = path.join(cache.dir, 'messages', 'a%40x.cz', 'a2.json');
  const before = fs.readFileSync(file, 'utf8');

  const manifest = await downloadCorpus(g, cache);
  assert.deepEqual(g.calls.full, ['a@x.cz/a1']); // the v1 record is not fetched again
  assert.equal(fs.readFileSync(file, 'utf8'), before); // … nor rewritten
  assert.equal(textExtractionVersionOf(cache.readMessage('a@x.cz', 'a2')), 1);
  assert.equal(cache.readMessage('a@x.cz', 'a1').textExtractionVersion, 2);

  const run = await runCorpus(cacheSource(cache), manifest);
  assert.deepEqual(run.results.map((r) => [r.id, r.status, r.urls]), [['a1', 'changed', 1], ['a2', 'changed', 1]]);
});
