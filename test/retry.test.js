import test from 'node:test';
import assert from 'node:assert/strict';
import { createPacer, withRetry } from '../src/gmail.js';
import { techError } from '../src/util.js';

const rateLimited = (message = 'Rate Limit Exceeded') =>
  Object.assign(new Error('x'), { response: { status: 403, headers: {}, data: { error: { message, errors: [{ reason: 'rateLimitExceeded' }] } } } });

test('requests of one account are paced; other accounts are independent', async () => {
  const pacer = createPacer(30);
  const t0 = Date.now();
  await Promise.all([1, 2, 3, 4].map(() => pacer.wait('a')));
  assert.ok(Date.now() - t0 >= 85, 'four requests need at least three intervals');
  const t1 = Date.now();
  await pacer.wait('b');
  assert.ok(Date.now() - t1 < 25);
});

test('a rate-limit error pauses the whole account, then the request succeeds', async () => {
  const pacer = createPacer(1);
  let calls = 0;
  const t0 = Date.now();
  const res = await withRetry(pacer, 'a', async () => (++calls < 3 ? Promise.reject(rateLimited()) : 'ok'), 8, 20);
  assert.equal(res, 'ok');
  assert.equal(calls, 3);
  assert.ok(Date.now() - t0 >= 55, 'backoff 20 + 40 ms');
  // Another worker of the same account waits for the shared pause as well.
  pacer.pause('a', 60);
  const t1 = Date.now();
  await pacer.wait('a');
  assert.ok(Date.now() - t1 >= 50);
});

test('"Retry after <time>" from Gmail is honoured', async () => {
  const pacer = createPacer(1);
  let calls = 0;
  const until = new Date(Date.now() + 150).toISOString();
  const t0 = Date.now();
  await withRetry(pacer, 'a', async () => (++calls < 2 ? Promise.reject(rateLimited(`User-rate limit exceeded.  Retry after ${until}`)) : 'ok'), 8, 1);
  assert.ok(Date.now() - t0 >= 120);
});

test('gives up after the attempt limit; non-retryable errors fail immediately', async () => {
  const pacer = createPacer(1);
  let calls = 0;
  await assert.rejects(withRetry(pacer, 'a', async () => { calls++; throw rateLimited(); }, 3, 1));
  assert.equal(calls, 3);
  calls = 0;
  const notFound = Object.assign(new Error('nf'), { response: { status: 404, data: {} } });
  await assert.rejects(withRetry(pacer, 'a', async () => { calls++; throw notFound; }, 8, 1));
  assert.equal(calls, 1);
});

test('technical error includes Google API message but no request data', () => {
  const e = rateLimited('Quota exceeded for quota metric');
  e.config = { headers: { Authorization: 'Bearer SECRET' } };
  assert.equal(techError(e), 'HTTP 403 rateLimitExceeded: Quota exceeded for quota metric');
});
