import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createArtifactStore, sha256 } from '../src/artifacts.ts';
import { createBootstrapService } from '../src/bootstrap/bootstrap.ts';
import { historicalizePending } from '../src/bootstrap/historicalize.ts';
import type { BootstrapReport } from '../src/bootstrap/report.ts';
import { openDb } from '../src/db.ts';
import { isEngineError } from '../src/errors.ts';
import { createSyncService } from '../src/sync/sync.ts';
import { FakeClock } from './fakes/fakeClock.ts';
import { FakeGmail } from './fakes/fakeGmail.ts';
import { defer, tempDir } from './fakes/tmp.ts';

// Synthetic T20 corpora (test/fixtures/t20): K3 3 + K4 2 + K5 2 identities over
// [2026-11-16T06:00Z, 2026-11-19T06:00Z), accounts a@ / b@example.test. No personal mail.
const FIXTURES = new URL('./fixtures/t20/', import.meta.url);
const fixtureDir = fileURLToPath(FIXTURES);
const A = 'a@example.test';
const B = 'b@example.test';
const at = (iso: string) => Date.parse(iso);
const ACTIVATION = at('2026-11-16T06:00:00Z');
const T20_END = at('2026-11-19T06:00:00Z');

const expectedFor = (dir: string) => Object.fromEntries(['K3', 'K4', 'K5'].map((k) =>
  [k, sha256(readFileSync(join(dir, k, 'corpus.json')))]));

const MARKS: Array<[string, string, string]> = [
  [A, 't3a', '2026-11-16T07:00:00Z'], [B, 't3b', '2026-11-16T12:00:00Z'], [A, 't3c', '2026-11-17T05:00:00Z'],
  [A, 't4a', '2026-11-17T08:00:00Z'], [B, 't4b', '2026-11-17T20:00:00Z'],
  [A, 't5a', '2026-11-18T09:00:00Z'], [B, 't5b', '2026-11-19T05:59:00Z'],
];

type T = Parameters<typeof defer>[0];

function setup(t: T) {
  const dir = tempDir(t);
  const db = openDb(join(dir, 'engine.db'));
  defer(t, () => db.close());
  const clock = new FakeClock('2026-11-26T08:00:00Z');
  const gmail = new FakeGmail([A, B]);
  const sync = createSyncService({ db, gmail, clock });
  const artifacts = createArtifactStore(join(dir, 'artifacts'));
  const boot = createBootstrapService({ db, sync, clock, artifacts, accounts: () => gmail.accounts() });
  const states = () => Object.fromEntries(
    db.all<{ k: string; state: string }>("SELECT account || '/' || gmail_id AS k, state FROM messages ORDER BY k")
      .map((r) => [r.k, r.state]));
  return { dir, db, clock, gmail, sync, artifacts, boot, states };
}

const rejectsWith = (fn: () => unknown, code: string) =>
  assert.throws(fn, (e) => isEngineError(e) && e.code === code);

test('import T20: twice → the same marks (idempotent); activation_from = start of K3', (t) => {
  const { boot, db } = setup(t);
  assert.equal(boot.status().status, 'none');
  const d1 = boot.importT20(fixtureDir, expectedFor(fixtureDir));
  assert.equal(d1.status, 'imported');
  assert.equal(d1.t20Count, 7);
  assert.equal(d1.activationFrom, ACTIVATION);
  const d2 = boot.importT20(fixtureDir, expectedFor(fixtureDir));
  assert.deepEqual(d2, d1);
  assert.equal(db.get<{ n: number }>('SELECT count(*) AS n FROM bootstrap_marks')!.n, 7);
  // Marks carry identities only, no text.
  assert.deepEqual(Object.keys(db.get<Record<string, unknown>>('SELECT * FROM bootstrap_marks LIMIT 1')!).sort(),
    ['account', 'corpus', 'gmail_id', 'internal_date']);
});

test('import T20 refuses: wrong hash, gap between windows, identity outside its window, a different second import', (t) => {
  const { boot, dir } = setup(t);
  const good = expectedFor(fixtureDir);
  rejectsWith(() => boot.importT20(fixtureDir, { ...good, K4: '0'.repeat(64) }), 'bad_request');
  rejectsWith(() => boot.importT20(join(dir, 'nope'), good), 'bad_request');
  assert.equal(boot.status().status, 'none', 'nothing written');

  const edit = (name: string, fn: (doc: { boundary: { from: string }; messages: Array<{ internalDate: number }> }) => void) => {
    const copy = join(dir, name);
    cpSync(fixtureDir, copy, { recursive: true });
    const file = join(copy, 'K4', 'corpus.json');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    fn(doc);
    writeFileSync(file, JSON.stringify(doc));
    return copy;
  };
  const gap = edit('gap', (d) => { d.boundary.from = '2026-11-17T07:00:00.000Z'; });
  rejectsWith(() => boot.importT20(gap, expectedFor(gap)), 'bad_request');
  const outside = edit('outside', (d) => { d.messages[0].internalDate = at('2026-11-18T06:00:00Z'); });
  rejectsWith(() => boot.importT20(outside, expectedFor(outside)), 'bad_request');
  assert.equal(boot.status().status, 'none');

  boot.importT20(fixtureDir, good);
  const other = edit('other', (d) => { d.messages.pop(); });
  rejectsWith(() => boot.importT20(other, expectedFor(other)), 'conflict');
  assert.equal(boot.status().t20Count, 7);
});

test('bootstrap end to end: scan, report without silent gap skipping, explicit boundary, later mail', async (t) => {
  const { boot, gmail, sync, db, clock, artifacts, states } = setup(t);
  boot.importT20(fixtureDir, expectedFor(fixtureDir));

  // Gmail: all marks except t4b (deleted), a gap message inside the T20 period, mail after T20.
  for (const [acc, id, iso] of MARKS) if (id !== 't4b') gmail.seed(acc, { id, internalDate: at(iso) });
  gmail.seed(A, { id: 'gap', internalDate: at('2026-11-17T10:00:00Z') });
  gmail.seed(A, { id: 'p20', internalDate: at('2026-11-20T09:00:00Z') });
  gmail.seed(B, { id: 'p24', internalDate: at('2026-11-24T09:00:00Z') });
  gmail.seed(B, { id: 'old', internalDate: at('2026-11-01T09:00:00Z') });

  // Before the activation scan: no automatic sync, no resolution.
  assert.equal((await sync.syncAll()).every((r) => !r.ok), true);
  assert.equal(gmail.calls.length, 0);
  rejectsWith(() => boot.resolve(T20_END, 'x'), 'bad_request');

  const dto = await boot.scan();
  assert.equal(dto.status, 'scanned');
  assert.deepEqual(states(), {
    [`${A}/gap`]: 'pending', [`${A}/p20`]: 'pending', [`${A}/t3a`]: 'processed_t20', [`${A}/t3c`]: 'processed_t20',
    [`${A}/t4a`]: 'processed_t20', [`${A}/t5a`]: 'processed_t20', [`${B}/p24`]: 'pending', [`${B}/t3b`]: 'processed_t20',
    [`${B}/t5b`]: 'processed_t20',
  });
  const report = dto.report as BootstrapReport;
  assert.equal(report.marks.total, 7);
  assert.equal(report.marks.found, 6);
  assert.deepEqual(report.marks.notFound.map((m) => [m.account, m.gmailId, m.corpus, m.accountUnavailable]), [[B, 't4b', 'K4', false]]);
  assert.deepEqual(report.t20WindowExtra.map((m) => [m.gmailId, m.state]), [['gap', 'pending']]);
  assert.deepEqual(report.pendingByDay, { '2026-11-17': 1, '2026-11-20': 1, '2026-11-24': 1 });
  assert.deepEqual(report.proposedBoundary, { boundary: T20_END, boundaryIso: '2026-11-19T06:00:00.000Z', autoConfirmed: false });
  assert.equal(report.estimates[0].label, 't20_end');
  assert.equal(report.estimates[0].deltaMessages, 2);
  assert.equal(report.estimates[0].becomeHistorical, 1);
  assert.ok(report.estimates[0].inputBytes > 0 && report.estimates[0].estTokens > 0);
  assert.equal(report.estimates.at(-1)!.label, '2026-11-26 07:00');
  assert.equal(report.jev.dataProcessingTerms, 'nedoloženy');
  assert.deepEqual(report.unavailableAccounts, []);
  // The report artifact matches the DB hash and contains no message text.
  const row = db.get<{ report_path: string; report_sha256: string }>('SELECT report_path, report_sha256 FROM bootstrap')!;
  assert.equal(dto.reportSha256, row.report_sha256);
  const raw = readFileSync(artifacts.absPath(row.report_path));
  assert.equal(sha256(raw), row.report_sha256);
  assert.ok(!/Předmět|Tělo|Odesílatel/.test(raw.toString('utf8')));
  // Status survives a new service instance (report re-read from the artifact and verified).
  const again = createBootstrapService({ db, sync, clock, artifacts, accounts: () => gmail.accounts() }).status();
  assert.deepEqual(again.report, dto.report);

  // Boundary: stale report, before activation, a running build → refused; nothing changes.
  rejectsWith(() => boot.resolve(T20_END, 'f'.repeat(64)), 'stale_report');
  rejectsWith(() => boot.resolve(ACTIVATION - 1, dto.reportSha256!), 'bad_request');
  rejectsWith(() => boot.resolve(clock.now() + 1, dto.reportSha256!), 'bad_request');
  db.run(`INSERT INTO builds (id, trigger, status, phase, boot_id, started_at, deadline_at)
          VALUES (1, 'adhoc', 'building', 'sync', 'x', 0, 1)`);
  rejectsWith(() => boot.resolve(T20_END, dto.reportSha256!), 'busy');
  db.run("UPDATE builds SET status = 'failed', fail_reason = 'internal' WHERE id = 1");
  assert.equal(states()[`${A}/gap`], 'pending');

  // The user chooses 2026-11-22 06:00Z: gap and p20 become historical, p24 stays in the delta.
  const boundary = at('2026-11-22T06:00:00Z');
  const resolved = boot.resolve(boundary, dto.reportSha256!);
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.boundary, boundary);
  assert.deepEqual(resolved.counts, { pending: 1, processed: 0, processed_t20: 6, historical: 2 });
  assert.deepEqual(JSON.parse(db.get<{ c: string }>('SELECT boundary_counts_json AS c FROM bootstrap')!.c),
    { movedToHistorical: 2, pending: 1, processed: 0, processed_t20: 6, historical: 2 });
  rejectsWith(() => boot.resolve(boundary, dto.reportSha256!), 'conflict');
  await assert.rejects(boot.scan(), (e) => isEngineError(e, 'conflict'));

  // After resolution: a late-synced message before the boundary goes to the delta (§3.2);
  // pre-activation mail is historical; a T20 identity stays processed_t20.
  gmail.deliver(A, { id: 'late', internalDate: at('2026-11-18T10:00:00Z') });
  gmail.deliver(B, { id: 'ancient', internalDate: at('2026-11-02T10:00:00Z') });
  gmail.addLabels(A, 't3a', ['STARRED']);
  await sync.syncAll();
  const s = states();
  assert.equal(s[`${A}/late`], 'pending');
  assert.equal(s[`${B}/ancient`], 'historical');
  assert.equal(s[`${A}/t3a`], 'processed_t20');
  assert.ok(gmail.calls.every((c) => c.method === 'GET'));
});

test('activation scan with an unavailable account: reported, boundary refused until a new scan succeeds', async (t) => {
  const { boot, gmail, db } = setup(t);
  boot.importT20(fixtureDir, expectedFor(fixtureDir));
  for (const [acc, id, iso] of MARKS) gmail.seed(acc, { id, internalDate: at(iso) });
  gmail.fail(B, 'getProfile', 'invalid_grant');

  const d1 = await boot.scan();
  const r1 = d1.report as BootstrapReport;
  assert.deepEqual(r1.unavailableAccounts.map((u) => [u.account, u.status]), [[B, 'needs_reauth']]);
  assert.deepEqual(r1.marks.notFound.map((m) => [m.gmailId, m.accountUnavailable]),
    [['t3b', true], ['t4b', true], ['t5b', true]]);
  assert.equal(db.get<{ h: string | null }>('SELECT history_id AS h FROM accounts WHERE account = ?', B)!.h, null);
  rejectsWith(() => boot.resolve(T20_END, d1.reportSha256!), 'bad_request');

  const d2 = await boot.scan();
  assert.notEqual(d2.reportSha256, d1.reportSha256);
  assert.equal((d2.report as BootstrapReport).marks.found, 7);
  rejectsWith(() => boot.resolve(T20_END, d1.reportSha256!), 'stale_report');
  assert.equal(boot.resolve(T20_END, d2.reportSha256!).status, 'resolved');
});

test('O9: resolution moves only pending mail ingested up to the approved scan; later mail before the boundary stays delta', async (t) => {
  const { boot, gmail, sync, clock, states } = setup(t);
  boot.importT20(fixtureDir, expectedFor(fixtureDir));
  gmail.seed(A, { id: 'p20', internalDate: at('2026-11-20T09:00:00Z') });
  const dto = await boot.scan();
  clock.advance(60_000);
  // Delivered after the report (late sync), received before the boundary: not part of what the user approved.
  gmail.deliver(A, { id: 'after-report', internalDate: at('2026-11-21T09:00:00Z') });
  await sync.syncAll();
  assert.equal(states()[`${A}/after-report`], 'pending');
  const r = boot.resolve(at('2026-11-22T06:00:00Z'), dto.reportSha256!);
  assert.equal(states()[`${A}/p20`], 'historical');
  assert.equal(states()[`${A}/after-report`], 'pending');
  assert.equal(r.counts.pending, 1);
});

test('O3 historicalize: explicit operator step, refused before resolution and during a build, report has counts only', async (t) => {
  const { boot, gmail, db, clock, artifacts, states } = setup(t);
  const deps = { db, clock, artifacts };
  rejectsWith(() => historicalizePending(deps, at('2026-11-25T00:00:00Z'), { confirm: true }), 'bad_request');
  boot.importT20(fixtureDir, expectedFor(fixtureDir));
  for (const [acc, id, iso] of MARKS) gmail.seed(acc, { id, internalDate: at(iso) });
  gmail.seed(A, { id: 'p23', internalDate: at('2026-11-23T09:00:00Z') });
  gmail.seed(B, { id: 'p24', internalDate: at('2026-11-24T09:00:00Z') });
  gmail.seed(A, { id: 'p25', internalDate: at('2026-11-25T09:00:00Z') });
  const dto = await boot.scan();
  rejectsWith(() => historicalizePending(deps, at('2026-11-25T00:00:00Z'), { confirm: true }), 'bad_request'); // not resolved
  boot.resolve(T20_END, dto.reportSha256!);

  const before = at('2026-11-25T00:00:00Z');
  rejectsWith(() => historicalizePending(deps, clock.now() + 1, { confirm: true }), 'bad_request');
  rejectsWith(() => historicalizePending(deps, Number.NaN, { confirm: true }), 'bad_request');
  // Dry run: counts only, nothing changes, no artifact.
  const dry = historicalizePending(deps, before, { confirm: false });
  assert.deepEqual([dry.confirmed, dry.moved, dry.byAccount], [false, 2, { [A]: 1, [B]: 1 }]);
  assert.equal(dry.reportPath, null);
  assert.equal(states()[`${A}/p23`], 'pending');

  db.run(`INSERT INTO builds (id, trigger, status, phase, boot_id, started_at, deadline_at)
          VALUES (1, 'adhoc', 'building', 'sync', 'x', 0, 1)`);
  rejectsWith(() => historicalizePending(deps, before, { confirm: true }), 'busy');
  assert.equal(states()[`${A}/p23`], 'pending');
  db.run("UPDATE builds SET status = 'failed', fail_reason = 'internal' WHERE id = 1");

  const done = historicalizePending(deps, before, { confirm: true });
  assert.deepEqual([done.confirmed, done.moved], [true, 2]);
  assert.deepEqual([states()[`${A}/p23`], states()[`${B}/p24`], states()[`${A}/p25`]], ['historical', 'historical', 'pending']);
  const raw = readFileSync(artifacts.absPath(done.reportPath!), 'utf8');
  assert.equal(sha256(Buffer.from(raw)), done.reportSha256);
  const rep = JSON.parse(raw);
  assert.equal(rep.before, before);
  assert.equal(rep.moved, 2);
  assert.deepEqual(rep.countsAfter, { pending: 1, processed: 0, processed_t20: 7, historical: 2 });
  assert.ok(!/Předmět|Tělo|Odesílatel|p23|p24/.test(raw), 'counts only: no text, no ids');
});
