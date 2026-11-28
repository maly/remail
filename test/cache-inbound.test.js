import test from 'node:test';
import assert from 'node:assert/strict';
import { collectAccount, isInboundCandidate } from '../src/cache.js';

const meta = (internalDate, labelIds = ['INBOX'], subject = 'Ahoj') => ({
  id: 'x', internalDate: String(internalDate), labelIds, payload: { headers: [{ name: 'Subject', value: subject }] },
});
const OPEN = { from: 0, cutoff: Infinity };

test('isInboundCandidate: read, archived and labelled mail is inbound', () => {
  assert.equal(isInboundCandidate(meta(5), OPEN), true);
  assert.equal(isInboundCandidate(meta(5, []), OPEN), true, 'archived (no INBOX)');
  assert.equal(isInboundCandidate(meta(5, ['Label_7', 'CATEGORY_PROMOTIONS']), OPEN), true);
  assert.equal(isInboundCandidate({ id: 'x', internalDate: '5' }, OPEN), true, 'no labels, no headers');
});

test('isInboundCandidate: SENT, DRAFT, SPAM, TRASH and own digests are not', () => {
  for (const l of ['SENT', 'DRAFT', 'SPAM', 'TRASH']) assert.equal(isInboundCandidate(meta(5, ['INBOX', l]), OPEN), false, l);
  assert.equal(isInboundCandidate(meta(5, ['INBOX'], 'Souhrn newsletterů 2026-11-20'), OPEN), false);
  assert.equal(isInboundCandidate(meta(5, ['INBOX'], 'Re: Souhrn newsletterů 2026-11-20'), OPEN), true);
});

test('isInboundCandidate: the window is closed on both ends', () => {
  const w = { from: 10, cutoff: 20 };
  assert.equal(isInboundCandidate(meta(9), w), false);
  assert.equal(isInboundCandidate(meta(10), w), true);
  assert.equal(isInboundCandidate(meta(20), w), true);
  assert.equal(isInboundCandidate(meta(21), w), false);
  assert.equal(isInboundCandidate(meta('nope'), OPEN), false, 'no valid internalDate');
});

test('collectAccount: skip(id) avoids getMetadata and drops the id; without skip nothing changes', async () => {
  const box = { a: meta(5), b: meta(6), c: meta(7, ['SENT']) };
  const fake = (metaCalls) => ({
    listIds: async () => ({ ids: Object.keys(box) }),
    getMetadata: async (_acc, id) => {
      metaCalls.push(id);
      return { ...box[id], id };
    },
  });

  const all = [];
  const r1 = await collectAccount(fake(all), 'u@x.cz', { from: 0, cutoff: 100 });
  assert.deepEqual(r1.map((m) => m.id), ['a', 'b']);
  assert.deepEqual(all, ['a', 'b', 'c']);

  const some = [];
  const r2 = await collectAccount(fake(some), 'u@x.cz', { from: 0, cutoff: 100, skip: (id) => id === 'a' });
  assert.deepEqual(r2, [{ account: 'u@x.cz', id: 'b', internalDate: 6 }]);
  assert.deepEqual(some, ['b', 'c']);
});
