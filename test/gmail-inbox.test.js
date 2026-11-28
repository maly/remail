import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { OAuth2Client } from 'google-auth-library';
import { createGmail, MODIFY_SCOPE } from '../src/gmail.js';
import { SCOPE } from '../src/config.js';

// V0.2 "Vyřízeno": the engine's Gmail client may remove / add INBOX (POST messages/{id}/modify), nothing else; the
// test tool's client (no inboxWrite) stays read-only. No network: OAuth2Client.prototype.request is replaced.
function setup(t, { inboxWrite, scope }) {
  const calls = [];
  mock.method(OAuth2Client.prototype, 'request', async (opts) => {
    calls.push(opts);
    return { data: { id: 'm1', labelIds: ['UNREAD'] } };
  });
  t.after(() => mock.restoreAll());
  const store = { readTokens: () => ({ 'a@x.cz': { access_token: 'at', refresh_token: 'rt', scope } }), writeTokens() {} };
  const gmail = createGmail({ clientId: 'id', clientSecret: 'secret', redirectUri: 'http://localhost/cb' }, store,
    inboxWrite === undefined ? undefined : { inboxWrite });
  return { gmail, calls };
}

const scopesOf = (url) => new URL(url).searchParams.get('scope').split(' ');

test('test tool: only gmail.readonly is requested, no write possible', async (t) => {
  const { gmail, calls } = setup(t, { scope: `${SCOPE} ${MODIFY_SCOPE}` });
  assert.deepEqual(scopesOf(gmail.authUrl()), [SCOPE]);
  assert.equal(gmail.canWriteInbox('a@x.cz'), false);
  await assert.rejects(gmail.setInbox('a@x.cz', 'm1', false), (e) => e.reason === 'insufficient_scope');
  assert.equal(calls.length, 0);
});

test('engine: gmail.modify is requested; the only write is INBOX off / on for one message', async (t) => {
  const { gmail, calls } = setup(t, { inboxWrite: true, scope: `${SCOPE} ${MODIFY_SCOPE}` });
  assert.deepEqual(scopesOf(gmail.authUrl()), [SCOPE, MODIFY_SCOPE]);
  assert.equal(gmail.canWriteInbox('a@x.cz'), true);
  await gmail.setInbox('a@x.cz', 'm/1', false);
  await gmail.setInbox('a@x.cz', 'm1', true);
  assert.deepEqual(calls.map((c) => [c.method, c.url.replace(/^.*\/users\/me/, ''), c.data]), [
    ['POST', '/messages/m%2F1/modify', { removeLabelIds: ['INBOX'] }],
    ['POST', '/messages/m1/modify', { addLabelIds: ['INBOX'] }],
  ]);
});

test('engine: an older read-only grant cannot write (needs a new authorization)', (t) => {
  const { gmail } = setup(t, { inboxWrite: true, scope: SCOPE });
  assert.equal(gmail.canWriteInbox('a@x.cz'), false);
  assert.equal(gmail.canWriteInbox('unknown@x.cz'), false);
});
