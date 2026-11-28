import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { OAuth2Client } from 'google-auth-library';
import { createGmail } from '../src/gmail.js';

// No network: OAuth2Client.prototype.request is replaced; every call is recorded.
function setup(t, respond) {
  const calls = [];
  mock.method(OAuth2Client.prototype, 'request', async (opts) => {
    calls.push(opts);
    return respond(opts);
  });
  t.after(() => mock.restoreAll());
  const store = { readTokens: () => ({ 'a@x.cz': { access_token: 'at', refresh_token: 'rt' } }), writeTokens() {} };
  const gmail = createGmail({ clientId: 'id', clientSecret: 'secret', redirectUri: 'http://localhost/cb' }, store);
  return { gmail, calls };
}

const notFound = () => Object.assign(new Error('Not Found'), { response: { status: 404, data: { error: { code: 404 } } } });

test('getProfile: GET /profile, historyId as a string', async (t) => {
  const { gmail, calls } = setup(t, () => ({ data: { emailAddress: 'a@x.cz', historyId: 12345, messagesTotal: 9 } }));
  assert.deepEqual(await gmail.getProfile('a@x.cz'), { emailAddress: 'a@x.cz', historyId: '12345' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.match(calls[0].url, /\/users\/me\/profile$/);
});

test('listHistory: maps every event type, de-duplicates ids, pages with pageToken, only GET', async (t) => {
  const pages = {
    first: {
      history: [
        { id: '101', messages: [{ id: 'm1' }], messagesAdded: [{ message: { id: 'm1', threadId: 't1' } }] },
        { id: '102', labelsAdded: [{ message: { id: 'm2' }, labelIds: ['STARRED'] }] },
        { id: '103', labelsRemoved: [{ message: { id: 'm1' }, labelIds: ['UNREAD'] }] },
        { id: '104', messagesDeleted: [{ message: { id: 'gone' } }] },
      ],
      historyId: '110',
      nextPageToken: 'p2',
    },
    p2: { history: [{ id: '105', labelsRemoved: [{ message: { id: 'm3' }, labelIds: ['SPAM'] }] }], historyId: 111 },
  };
  const { gmail, calls } = setup(t, (o) => ({ data: pages[o.params.pageToken ?? 'first'] }));

  const p1 = await gmail.listHistory('a@x.cz', '100');
  assert.deepEqual(p1, { ids: ['m1', 'm2'], historyId: '110', nextPageToken: 'p2' });
  const p2 = await gmail.listHistory('a@x.cz', '100', 'p2');
  assert.deepEqual(p2, { ids: ['m3'], historyId: '111', nextPageToken: undefined });

  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.method, 'GET');
    assert.match(c.url, /\/users\/me\/history$/);
    assert.equal(c.params.startHistoryId, '100');
    assert.equal(c.params.maxResults, 500);
    assert.equal('historyTypes' in c.params, false, 'all event types are requested');
  }
  assert.equal('pageToken' in calls[0].params, false);
  assert.equal(calls[1].params.pageToken, 'p2');
});

test('listHistory: an empty history page has no ids', async (t) => {
  const { gmail } = setup(t, () => ({ data: { historyId: '7' } }));
  assert.deepEqual(await gmail.listHistory('a@x.cz', '7'), { ids: [], historyId: '7', nextPageToken: undefined });
});

test('listHistory: HTTP 404 (expired cursor) propagates with status 404 and is not retried', async (t) => {
  const { gmail, calls } = setup(t, () => {
    throw notFound();
  });
  await assert.rejects(gmail.listHistory('a@x.cz', '1'), (e) => e?.response?.status === 404);
  assert.equal(calls.length, 1);
});
