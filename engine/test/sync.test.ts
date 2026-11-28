import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { GmailError, gmailPortFrom, isGmailError, type LegacyGmail } from '../src/gmail/port.ts';
import {
  CONTENT_RETRY_INTERVAL_MS, createSyncPoller, createSyncService, MAX_CONTENT_ATTEMPTS, SYNC_BOOTSTRAP_MISSING, SYNC_BOOTSTRAP_NOT_SCANNED, SYNC_TIMEOUT,
} from '../src/sync/sync.ts';
import type { AccountSyncResult, GmailPort, SyncService } from '../src/types.ts';
import { FakeClock } from './fakes/fakeClock.ts';
import { FakeGmail } from './fakes/fakeGmail.ts';
import { defer, tempDir } from './fakes/tmp.ts';

const A = 'a@example.test';
const B = 'b@example.test';
const ACTIVATION = Date.parse('2026-11-16T06:00:00Z');
const at = (iso: string) => Date.parse(iso);

type T = Parameters<typeof defer>[0];

function setup(t: T, o: { bootstrap?: 'none' | 'imported' | 'scanned' | 'resolved'; boundary?: number; gmail?: GmailPort } = {}) {
  const db = openDb(join(tempDir(t), 'engine.db'));
  defer(t, () => db.close());
  const clock = new FakeClock('2026-11-26T08:00:00Z');
  const gmail = (o.gmail ?? new FakeGmail([A, B])) as FakeGmail; // a wrapper port is only used for syncing
  const status = o.bootstrap ?? 'scanned';
  if (status !== 'none') {
    db.run("INSERT INTO bootstrap (id, status, activation_from, t20_sources_json, boundary) VALUES (1, ?, ?, '[]', ?)",
      status, ACTIVATION, o.boundary ?? null);
  }
  const sync = createSyncService({ db, gmail, clock });
  const rows = (account?: string) => db.all<{ account: string; gmail_id: string; state: string; ingest_via: string }>(
    `SELECT account, gmail_id, state, ingest_via FROM messages ${account ? 'WHERE account = ?' : ''} ORDER BY account, gmail_id`,
    ...(account ? [account] : []),
  );
  const ids = (account?: string) => rows(account).map((r) => r.gmail_id);
  const cursor = (account: string) =>
    db.get<{ history_id: string | null; status: string; error: string | null }>(
      'SELECT history_id, status, error FROM accounts WHERE account = ?', account)!;
  const content = (account: string, id: string) => db.get<{ status: string; attempts: number; subject: string; body: string | null;
    from_hdr: string | null; error: string | null; text_extraction_version: number | null }>(
    `SELECT c.* FROM message_content c JOIN messages m ON m.seq = c.seq WHERE m.account = ? AND m.gmail_id = ?`, account, id);
  return { db, clock, gmail, sync, rows, ids, cursor, content };
}

const byAccount = (r: AccountSyncResult[]) => Object.fromEntries(r.map((x) => [x.account, x]));

test('multi-account rescan: read, archived and labelled mail is taken; SENT/DRAFT/SPAM/TRASH and digests are not', async (t) => {
  const { gmail, sync, ids, cursor, content } = setup(t);
  gmail.seed(A, { id: 'read', internalDate: at('2026-11-20T08:00:00Z'), labelIds: ['INBOX'] });
  gmail.seed(A, { id: 'archived', internalDate: at('2026-11-20T09:00:00Z'), labelIds: [] });
  gmail.seed(A, { id: 'labelled', internalDate: at('2026-11-20T10:00:00Z'), labelIds: ['Label_1', 'CATEGORY_UPDATES'] });
  gmail.seed(A, { id: 'unread', internalDate: at('2026-11-21T10:00:00Z'), labelIds: ['INBOX', 'UNREAD'] });
  gmail.seed(A, { id: 'sent', internalDate: at('2026-11-20T11:00:00Z'), labelIds: ['SENT'] });
  gmail.seed(A, { id: 'draft', internalDate: at('2026-11-20T11:00:00Z'), labelIds: ['DRAFT'] });
  gmail.seed(A, { id: 'spam', internalDate: at('2026-11-20T11:00:00Z'), labelIds: ['SPAM'] });
  gmail.seed(A, { id: 'trash', internalDate: at('2026-11-20T11:00:00Z'), labelIds: ['TRASH'] });
  gmail.seed(A, { id: 'digest', internalDate: at('2026-11-20T11:00:00Z'), subject: 'Souhrn newsletterů 2026-11-20' });
  gmail.seed(A, { id: 'before-activation', internalDate: at('2026-11-10T11:00:00Z') });
  gmail.seed(B, { id: 'b1', internalDate: at('2026-11-22T08:00:00Z'), labelIds: ['INBOX'] });

  const r1 = byAccount(await sync.syncAll());
  assert.equal(r1[A].mode, 'rescan');
  assert.equal(r1[A].inserted, 4);
  assert.equal(r1[B].inserted, 1);
  assert.deepEqual(ids(A), ['archived', 'labelled', 'read', 'unread']);
  assert.deepEqual(ids(B), ['b1']);
  assert.equal(cursor(A).history_id, gmail.historyIdOf(A));
  assert.equal(cursor(A).status, 'ok');
  const c = content(A, 'read')!;
  assert.equal(c.status, 'ok');
  assert.equal(c.subject, 'Předmět read');
  assert.equal(c.body, 'Tělo read');
  assert.equal(c.text_extraction_version, 2);

  // Idempotent: a second sync (incremental now) adds nothing.
  const fullBefore = gmail.count('getFull');
  const r2 = byAccount(await sync.syncAll());
  assert.equal(r2[A].mode, 'incremental');
  assert.equal(r2[A].inserted + r2[B].inserted, 0);
  assert.deepEqual(ids(A), ['archived', 'labelled', 'read', 'unread']);
  assert.equal(gmail.count('getFull'), fullBefore);
  // And a forced rescan neither duplicates nor re-reads metadata of known messages.
  const metaBefore = gmail.count('getMetadata', A);
  await sync.rescanAll();
  assert.equal(ids(A).length, 4);
  assert.equal(gmail.count('getMetadata', A) - metaBefore, 1, 'only the listed unknown non-candidate (the digest)');
  assert.ok(gmail.calls.every((x) => x.method === 'GET'));
});

test('independent cursors; history events of every type are candidates; known ids are skipped', async (t) => {
  const { gmail, sync, ids, rows, cursor } = setup(t);
  await sync.syncAll();
  const curB = cursor(B).history_id;

  gmail.deliver(A, { id: 'n1', internalDate: at('2026-11-26T07:59:00Z') });
  gmail.deliver(A, { id: 'n2', internalDate: at('2026-11-26T07:59:30Z'), labelIds: ['INBOX'] });
  gmail.deliver(A, { id: 'spam1', internalDate: at('2026-11-25T07:00:00Z'), labelIds: ['SPAM'] });
  const r = byAccount(await sync.syncAll());
  assert.equal(r[A].mode, 'incremental');
  assert.equal(r[A].inserted, 2);
  assert.equal(r[B].inserted, 0);
  assert.equal(cursor(A).history_id, gmail.historyIdOf(A));
  assert.equal(cursor(B).history_id, curB, 'B has no events, its cursor stays');

  // Read / label changes on a known message do not duplicate it; leaving Spam makes a message inbound.
  gmail.removeLabels(A, 'n1', ['UNREAD']);
  gmail.addLabels(A, 'n2', ['STARRED']);
  gmail.removeLabels(A, 'spam1', ['SPAM']);
  const metaBefore = gmail.count('getMetadata', A);
  const r2 = byAccount(await sync.syncAll());
  assert.equal(r2[A].inserted, 1);
  assert.equal(gmail.count('getMetadata', A) - metaBefore, 1, 'only spam1 is unknown');
  assert.deepEqual(ids(A), ['n1', 'n2', 'spam1']);
  assert.ok(rows(A).every((x) => x.state === 'pending' && x.ingest_via === 'history'));
});

test('late-synced message: old internalDate still goes to the delta; T20 identities and pre-activation mail do not', async (t) => {
  const { db, gmail, sync, rows } = setup(t);
  db.run("INSERT INTO bootstrap_marks (account, gmail_id, internal_date, corpus) VALUES (?, 't20', ?, 'K3')", A, at('2026-11-16T07:00:00Z'));
  await sync.syncAll();
  gmail.deliver(A, { id: 'late', internalDate: at('2026-11-17T09:00:00Z') });
  gmail.deliver(A, { id: 't20', internalDate: at('2026-11-16T07:00:00Z') });
  gmail.deliver(A, { id: 'ancient', internalDate: at('2026-10-01T09:00:00Z') });
  await sync.syncAll();
  assert.deepEqual(rows(A).map((r) => [r.gmail_id, r.state]),
    [['ancient', 'historical'], ['late', 'pending'], ['t20', 'processed_t20']]);
});

test('expired cursor (404) → rescan of that account only, no gap and no duplicates', async (t) => {
  const { gmail, sync, ids, rows } = setup(t);
  gmail.seed(A, { id: 'a0', internalDate: at('2026-11-20T08:00:00Z') });
  await sync.syncAll();
  gmail.deliver(A, { id: 'a1', internalDate: at('2026-11-25T08:00:00Z') });
  gmail.deliver(B, { id: 'b1', internalDate: at('2026-11-25T08:00:00Z') });
  gmail.expireHistory(A);
  gmail.seed(A, { id: 'a-silent', internalDate: at('2026-11-24T08:00:00Z') }); // no history event at all

  const r = byAccount(await sync.syncAll());
  assert.equal(r[A].mode, 'rescan');
  assert.equal(r[A].ok, true);
  assert.equal(r[B].mode, 'incremental');
  // B: one full rescan + the one-off trailing re-list of its first incremental sync (review O2), no second rescan.
  assert.equal(gmail.count('listIds', B), 2, 'B was not rescanned again');
  assert.deepEqual(ids(A), ['a-silent', 'a0', 'a1']);
  assert.deepEqual(ids(B), ['b1']);
  assert.equal(rows(A).find((x) => x.gmail_id === 'a-silent')!.ingest_via, 'rescan');
});

test('getMetadata failure: no transaction, the cursor stays; the next sync takes the message exactly once', async (t) => {
  const { gmail, sync, ids, cursor } = setup(t);
  await sync.syncAll();
  const before = cursor(A).history_id;
  gmail.deliver(A, { id: 'x1', internalDate: at('2026-11-26T07:00:00Z') });
  gmail.deliver(A, { id: 'x2', internalDate: at('2026-11-26T07:01:00Z') });
  gmail.deliver(B, { id: 'y1', internalDate: at('2026-11-26T07:00:00Z') });
  gmail.fail(A, 'getMetadata', 'http500', { id: 'x2' });

  const r = byAccount(await sync.syncAll());
  assert.equal(r[A].ok, false);
  assert.equal(r[A].status, 'error');
  assert.match(r[A].error!, /HTTP 500/);
  assert.equal(cursor(A).history_id, before);
  assert.equal(cursor(A).status, 'error');
  assert.deepEqual(ids(A), [], 'x1 is not stored either');
  assert.equal(r[B].ok, true);
  assert.deepEqual(ids(B), ['y1']);

  const r2 = byAccount(await sync.syncAll());
  assert.equal(r2[A].ok, true);
  assert.deepEqual(ids(A), ['x1', 'x2']);
  assert.equal(cursor(A).status, 'ok');
  assert.equal(cursor(A).error, null);
});

test('account outage: 500 or invalid_grant keeps the cursor; invalid_grant → needs_reauth', async (t) => {
  const { gmail, sync, cursor, ids } = setup(t);
  await sync.syncAll();
  const curA = cursor(A).history_id;
  const curB = cursor(B).history_id;
  gmail.deliver(A, { id: 'a1', internalDate: at('2026-11-26T07:00:00Z') });
  gmail.deliver(B, { id: 'b1', internalDate: at('2026-11-26T07:00:00Z') });
  gmail.fail(A, 'listHistory', 'http500');
  gmail.fail(B, 'listHistory', 'invalid_grant');

  const r = byAccount(await sync.syncAll());
  assert.deepEqual([r[A].ok, r[A].status, r[B].ok, r[B].status], [false, 'error', false, 'needs_reauth']);
  assert.equal(cursor(A).history_id, curA);
  assert.equal(cursor(B).history_id, curB);
  assert.deepEqual(ids(), []);

  const r2 = byAccount(await sync.syncAll());
  assert.ok(r2[A].ok && r2[B].ok);
  assert.deepEqual(ids(), ['a1', 'b1']);
});

test('rescan reads H0 before listing: mail delivered during the listing arrives incrementally', async (t) => {
  const { gmail, sync, clock, ids } = setup(t);
  for (let i = 0; i < 5; i++) gmail.seed(A, { id: `s${i}`, internalDate: at(`2026-11-2${i}T08:00:00Z`) });
  let delivered = false;
  gmail.onListIds = (account) => {
    if (account !== A || delivered) return;
    delivered = true;
    clock.advance(1000);
    gmail.deliver(A, { id: 'during', internalDate: clock.now() });
  };
  const r = byAccount(await sync.rescanAll());
  assert.equal(r[A].inserted, 5);
  assert.ok(!ids(A).includes('during'), 'newest first: already past page 0 of the listing');
  const r2 = byAccount(await sync.syncAll());
  assert.equal(r2[A].mode, 'incremental');
  assert.ok(ids(A).includes('during'));
  assert.equal(ids(A).length, 6);
});

test('getFull failure → retrying with the metadata subject; retries → ok, or failed after 5 attempts', async (t) => {
  const { gmail, sync, content, clock } = setup(t);
  await sync.syncAll();
  gmail.deliver(A, { id: 'flaky', internalDate: at('2026-11-26T07:00:00Z') });
  gmail.deliver(A, { id: 'broken', internalDate: at('2026-11-26T07:01:00Z') });
  gmail.fail(A, 'getFull', 'http500', { id: 'flaky', times: 2 });
  gmail.fail(A, 'getFull', 'http500', { id: 'broken', times: 99 });
  const r = byAccount(await sync.syncAll());
  assert.equal(r[A].inserted, 2, 'messages are stored and the cursor moves');
  const c0 = content(A, 'flaky')!;
  assert.deepEqual([c0.status, c0.attempts, c0.subject, c0.body, c0.from_hdr], ['retrying', 1, 'Předmět flaky', null, null]);
  assert.match(c0.error!, /HTTP 500/);

  clock.advance(CONTENT_RETRY_INTERVAL_MS);
  assert.equal(await sync.retryContent(), 0);
  assert.equal(content(A, 'flaky')!.attempts, 2);
  clock.advance(CONTENT_RETRY_INTERVAL_MS);
  assert.equal(await sync.retryContent(), 1);
  const c1 = content(A, 'flaky')!;
  assert.deepEqual([c1.status, c1.attempts, c1.body, c1.error], ['ok', 3, 'Tělo flaky', null]);

  for (let i = content(A, 'broken')!.attempts; i < MAX_CONTENT_ATTEMPTS; i++) {
    clock.advance(CONTENT_RETRY_INTERVAL_MS);
    await sync.retryContent();
  }
  const c2 = content(A, 'broken')!;
  assert.deepEqual([c2.status, c2.attempts], ['failed', MAX_CONTENT_ATTEMPTS]);
  const calls = gmail.count('getFull');
  clock.advance(CONTENT_RETRY_INTERVAL_MS);
  await sync.retryContent();
  assert.equal(gmail.count('getFull'), calls, 'failed content is not retried');
});

test('retryContent waits CONTENT_RETRY_INTERVAL_MS between attempts, so a fast poller cannot burn the attempts', async (t) => {
  const { gmail, sync, content, clock, db } = setup(t);
  await sync.syncAll();
  gmail.deliver(A, { id: 'outage', internalDate: at('2026-11-26T07:00:00Z') });
  gmail.fail(A, 'getFull', 'http500', { id: 'outage', times: 2 });
  await sync.syncAll();
  assert.equal(content(A, 'outage')!.attempts, 1);
  // A 30 s poller: ten passes in five minutes make no new attempt until the interval has passed.
  for (let i = 0; i < 9; i++) {
    clock.advance(30_000);
    await sync.retryContent();
  }
  assert.equal(content(A, 'outage')!.attempts, 1, 'no retry before the interval');
  clock.advance(30_000);
  await sync.retryContent();
  assert.equal(content(A, 'outage')!.attempts, 2, 'retried once the interval has passed');
  // Gmail recovers: the next due attempt succeeds, long before the message would have failed.
  clock.advance(CONTENT_RETRY_INTERVAL_MS);
  assert.equal(await sync.retryContent(), 1);
  assert.equal(content(A, 'outage')!.status, 'ok');
  // A row from before migration v4 (no last attempt time) is due right away.
  gmail.deliver(A, { id: 'legacy', internalDate: at('2026-11-26T07:05:00Z') });
  gmail.fail(A, 'getFull', 'http500', { id: 'legacy', times: 1 });
  await sync.syncAll();
  db.run("UPDATE message_content SET last_attempt_at = NULL WHERE status = 'retrying'");
  assert.equal(await sync.retryContent(), 1);
});

test('retryContent: a message deleted meanwhile → failed; a needs_reauth account is skipped', async (t) => {
  const { gmail, sync, content, db, clock } = setup(t);
  await sync.syncAll();
  gmail.deliver(A, { id: 'gone', internalDate: at('2026-11-26T07:00:00Z') });
  gmail.deliver(B, { id: 'wait', internalDate: at('2026-11-26T07:00:00Z') });
  gmail.fail(A, 'getFull', 'http500', { id: 'gone' });
  gmail.fail(B, 'getFull', 'http500', { id: 'wait' });
  await sync.syncAll();
  gmail.remove(A, 'gone');
  db.run("UPDATE accounts SET status = 'needs_reauth' WHERE account = ?", B);
  clock.advance(CONTENT_RETRY_INTERVAL_MS);
  await sync.retryContent();
  assert.deepEqual([content(A, 'gone')!.status, content(A, 'gone')!.error], ['failed', 'not_found']);
  assert.deepEqual([content(B, 'wait')!.status, content(B, 'wait')!.attempts], ['retrying', 1]);
});

test('no automatic sync before the activation scan: no Gmail call at all', async (t) => {
  for (const [bootstrap, error] of [['none', SYNC_BOOTSTRAP_MISSING], ['imported', SYNC_BOOTSTRAP_NOT_SCANNED]] as const) {
    await t.test(bootstrap, async (tt) => {
      const { gmail, sync } = setup(tt, { bootstrap });
      const r = await sync.syncAll();
      assert.deepEqual(r.map((x) => [x.ok, x.error]), [[false, error], [false, error]]);
      assert.equal(gmail.calls.length, 0);
    });
  }
});

test('concurrent syncs of one account are serialised (no duplicates)', async (t) => {
  const { gmail, sync, ids } = setup(t);
  for (let i = 0; i < 4; i++) gmail.seed(A, { id: `c${i}`, internalDate: at(`2026-11-2${i}T08:00:00Z`) });
  const [r1, r2] = await Promise.all([sync.syncAll(), sync.syncAll()]);
  assert.equal(byAccount(r1)[A].inserted + byAccount(r2)[A].inserted, 4);
  assert.equal(byAccount(r2)[A].mode, 'incremental', 'the queued run already sees the cursor');
  assert.equal(ids(A).length, 4);
});

test('syncAll deadline: a hanging account is reported as sync_timeout, the others are not delayed', async (t) => {
  class HangingGmail extends FakeGmail {
    release: () => void = () => {};
    hung = false;
    override async listHistory(account: string, start: string, pageToken?: string) {
      if (account === B && !this.hung) {
        this.hung = true;
        await new Promise<void>((r) => { this.release = r; });
      }
      return super.listHistory(account, start, pageToken);
    }
  }
  const gmail = new HangingGmail([A, B]);
  const { sync, clock, db } = setup(t, { gmail });
  db.run("INSERT INTO accounts (account, history_id, status) VALUES (?, '1000', 'ok'), (?, '1000', 'ok')", A, B);
  const p = sync.syncAll({ deadlineAt: clock.now() + 90_000 });
  await new Promise((r) => setImmediate(r));
  clock.advance(90_000);
  const r = byAccount(await p);
  assert.equal(r[A].ok, true);
  assert.deepEqual([r[B].ok, r[B].error, r[B].status], [false, SYNC_TIMEOUT, 'ok']);
  gmail.release();
  await sync.syncAccount(B); // queued behind the hanging one; resolves once it finished
});

test('poller: syncAll + retryContent every interval, ticks never overlap, stop waits', async () => {
  const clock = new FakeClock();
  const log: string[] = [];
  let release: () => void = () => {};
  const stub: SyncService = {
    async syncAll() {
      log.push('sync');
      await new Promise<void>((r) => { release = r; });
      return [];
    },
    async rescanAll() { return []; },
    async retryContent() { log.push('retry'); return 0; },
  };
  const poller = createSyncPoller({ sync: stub, clock, intervalS: 300 });
  poller.start();
  clock.advance(299_000);
  assert.deepEqual(log, []);
  clock.advance(1_000);
  assert.deepEqual(log, ['sync']);
  poller.kick();
  clock.advance(600_000);
  assert.deepEqual(log, ['sync'], 'no overlap while a tick runs');
  release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ['sync', 'retry']);
  const stopping = poller.stop();
  await stopping;
  clock.advance(1_000_000);
  assert.deepEqual(log, ['sync', 'retry']);
});

test('poller.runNow: joins a running pass, resolves after it, restarts the interval; no-op when stopped', async () => {
  const clock = new FakeClock();
  const log: string[] = [];
  let release: () => void = () => {};
  const stub: SyncService = {
    async syncAll() {
      log.push('sync');
      await new Promise<void>((r) => { release = r; });
      return [];
    },
    async rescanAll() { return []; },
    async retryContent() { log.push('retry'); return 0; },
  };
  const poller = createSyncPoller({ sync: stub, clock, intervalS: 300 });
  await poller.runNow();
  assert.deepEqual(log, [], 'stopped poller does nothing');
  poller.start();
  clock.advance(200_000);
  let done = false;
  const a = poller.runNow().then(() => { done = true; });
  const b = poller.runNow();
  assert.deepEqual(log, ['sync'], 'second request joins the running pass');
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false);
  release();
  await Promise.all([a, b]);
  assert.deepEqual(log, ['sync', 'retry']);
  clock.advance(299_000);
  assert.deepEqual(log, ['sync', 'retry'], 'next timer pass counts from the end of the manual one');
  clock.advance(1_000);
  assert.deepEqual(log, ['sync', 'retry', 'sync']);
  release();
  await poller.stop();
});

test('GmailPort adapter: 404 → null / cursor_expired; raw errors are reduced (no Authorization header)', async () => {
  const gaxios = (status: number, data: unknown = {}) => Object.assign(new Error('Request failed'), {
    response: { status, data, config: { headers: { Authorization: 'Bearer SECRET-TOKEN' } } },
    config: { headers: { Authorization: 'Bearer SECRET-TOKEN' } },
  });
  const legacy: LegacyGmail = {
    accountIds: () => [B, A],
    getProfile: async () => ({ emailAddress: A, historyId: '77' }),
    listHistory: async (_a, start) => {
      if (start === 'old') throw gaxios(404);
      if (start === 'boom') throw gaxios(500, { error: { errors: [{ reason: 'backendError' }] } });
      return { ids: ['m'], historyId: '78' };
    },
    listIds: async () => { throw gaxios(400, { error: 'invalid_grant' }); },
    getMetadata: async (_a, id) => { if (id === 'gone') throw gaxios(404); return { id, internalDate: '1' }; },
    getFull: async () => { throw gaxios(404); },
  };
  const port = gmailPortFrom(legacy);
  assert.deepEqual(port.accounts(), [B, A]);
  assert.deepEqual(await port.getProfile(A), { historyId: '77' });
  assert.deepEqual(await port.listHistory(A, '1'), { ids: ['m'], historyId: '78' });
  assert.equal(await port.getMetadata(A, 'gone'), null);
  assert.deepEqual(await port.getMetadata(A, 'x'), { id: 'x', internalDate: '1' });
  assert.equal(await port.getFull(A, 'x'), null);
  await assert.rejects(port.listHistory(A, 'old'), (e) => isGmailError(e, 'cursor_expired'));
  await assert.rejects(port.listHistory(A, 'boom'), (e) => {
    assert.ok(e instanceof GmailError);
    assert.equal(e.code, 'gmail_error');
    assert.equal(e.status, 500);
    assert.ok(!JSON.stringify({ m: e.message, ...e }).includes('SECRET'));
    return true;
  });
  await assert.rejects(port.listIds(A, 'q'), (e) => isGmailError(e, 'invalid_grant') && !e.message.includes('SECRET'));
});

// ── review fixes O2, O3, O4, O6 ──────────────────────────────────────────────────────────────────────────────

// A GmailPort delegating to a FakeGmail (bound: the fake uses private fields) with some methods replaced.
function wrap(fake: FakeGmail, over: Partial<GmailPort>): GmailPort {
  return {
    accounts: () => fake.accounts(),
    getProfile: (a) => fake.getProfile(a),
    listHistory: (a, s, p) => fake.listHistory(a, s, p),
    listIds: (a, q, p) => fake.listIds(a, q, p),
    getMetadata: (a, id) => fake.getMetadata(a, id),
    getFull: (a, id) => fake.getFull(a, id),
    ...over,
  };
}

test('O2 rescan has no upper cutoff: mail stamped ahead of the local clock (skew) is not lost', async (t) => {
  const { gmail, sync, clock, ids } = setup(t);
  // Existed before H0 (no history event after the cursor), but Gmail's internalDate is ahead of the local clock.
  gmail.seed(A, { id: 'skewed', internalDate: clock.now() + 120_000 });
  await sync.rescanAll();
  await sync.syncAll();
  clock.advance(3_600_000);
  await sync.syncAll();
  assert.ok(ids(A).includes('skewed'), 'a rescan with cutoff = local now would miss it forever');
});

test('O2 search lag: the next incremental sync after a rescan re-lists a trailing window before the rescan start', async (t) => {
  const fake = new FakeGmail([A, B]);
  const hidden = new Set<string>();
  // Gmail search index lags: a message already delivered (history event before H0) is not listed yet.
  const port: GmailPort = wrap(fake, {
    async listIds(account: string, q: string, pageToken?: string) {
      const r = await fake.listIds(account, q, pageToken);
      return { ...r, ids: r.ids.filter((id) => !hidden.has(id)) };
    },
  });
  const { sync, clock, ids, db } = setup(t, { gmail: port });
  const t0 = clock.now();
  fake.deliver(A, { id: 'lagging', internalDate: t0 - 60_000 });
  hidden.add('lagging');
  await sync.rescanAll();
  assert.ok(!ids(A).includes('lagging'));
  hidden.clear();                                    // the index caught up
  clock.advance(300_000);
  const r = byAccount(await sync.syncAll());
  assert.equal(r[A].mode, 'incremental');
  assert.ok(ids(A).includes('lagging'), 'trailing re-list after the rescan finds it');
  // Only once: the following incremental sync does not list again.
  const lists = fake.count('listIds', A);
  await sync.syncAll();
  assert.equal(fake.count('listIds', A), lists);
  assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE gmail_id = 'lagging'")!.n, 1);
});

test('O3 account first synced after resolution: mail before the boundary is historical, later mail is pending', async (t) => {
  const C = 'c@example.test';
  const boundary = at('2026-11-24T06:00:00Z');
  const { gmail, sync, rows, db } = setup(t, { bootstrap: 'resolved', boundary });
  db.run("INSERT INTO accounts (account, history_id, status) VALUES (?, '1000', 'ok'), (?, '1000', 'ok')", A, B);
  gmail.addAccount(C);
  gmail.seed(C, { id: 'c-old', internalDate: at('2026-11-18T08:00:00Z') });
  gmail.seed(C, { id: 'c-new', internalDate: at('2026-11-25T08:00:00Z') });
  gmail.seed(C, { id: 'c-ancient', internalDate: at('2026-11-01T08:00:00Z') });
  // An existing account: a late-synced message before the boundary is still delta (§7 point 5).
  gmail.deliver(A, { id: 'a-late', internalDate: at('2026-11-18T09:00:00Z') });
  await sync.syncAll();
  assert.deepEqual(rows(C).map((r) => [r.gmail_id, r.state]), [['c-new', 'pending'], ['c-old', 'historical']]);
  assert.deepEqual(rows(A).map((r) => [r.gmail_id, r.state]), [['a-late', 'pending']]);
});

test('O4 multi-page history: the cursor is the FIRST page historyId (a change between pages is not skipped)', async (t) => {
  const fake = new FakeGmail([A, B]);
  let page0Seen = false;
  const after = new Set<string>();
  const port: GmailPort = wrap(fake, {
    async listHistory(account: string, start: string, pageToken?: string) {
      const r = await fake.listHistory(account, start, pageToken);
      if (account === A && !pageToken && !page0Seen) {
        page0Seen = true;
        fake.deliver(A, { id: 'between-pages', internalDate: Date.parse('2026-11-26T07:59:59Z') });
        after.add('between-pages');
      }
      // Gmail lists a consistent snapshot: events after page 0 are not returned, but historyId advances.
      return { ...r, ids: r.ids.filter((id) => !after.has(id)) };
    },
  });
  const { sync, ids, cursor } = setup(t, { gmail: port });
  await sync.syncAll();
  for (let i = 0; i < 5; i++) fake.deliver(A, { id: `p${i}`, internalDate: at(`2026-11-26T07:0${i}:00Z`) });
  const first = fake.historyIdOf(A);
  await sync.syncAll();
  assert.equal(cursor(A).history_id, first);
  after.clear();
  await sync.syncAll();
  assert.ok(ids(A).includes('between-pages'));
});

test('O6 accounts() failure is reported as a failed sync, not as zero accounts', async (t) => {
  const fake = new FakeGmail([A, B]);
  let broken = false;
  const port: GmailPort = wrap(fake, {
    accounts() {
      if (broken) throw new Error('tokens.json unreadable');
      return fake.accounts();
    },
  });
  const { sync } = setup(t, { gmail: port });
  await sync.syncAll();
  broken = true;
  const r = await sync.syncAll();
  assert.ok(r.length >= 1, 'never an empty result');
  assert.ok(r.every((x) => !x.ok && x.status === 'error'));
  assert.deepEqual(r.map((x) => x.account), [A, B], 'known accounts reported as unsynced');
  const r2 = await sync.rescanAll();
  assert.ok(r2.length >= 1 && r2.every((x) => !x.ok));
});

test('O6 accounts() failure with no known account still yields a failed result', async (t) => {
  const port: GmailPort = wrap(new FakeGmail([A]), {
    accounts(): string[] { throw new Error('boom'); },
  });
  const { sync } = setup(t, { gmail: port });
  const r = await sync.syncAll();
  assert.equal(r.length, 1);
  assert.equal(r[0].ok, false);
});
