import crypto from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { SCOPE } from './config.js';
import { techError } from './util.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const STATE_TTL_MS = 10 * 60 * 1000;
const RETRY_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'backendError']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isRetryable(e) {
  const status = e?.response?.status;
  if (status === undefined) return ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED'].includes(e?.code ?? e?.cause?.code);
  if (status === 429 || status >= 500) return true;
  return status === 403 && RETRY_REASONS.has(e.response.data?.error?.errors?.[0]?.reason);
}

// Gmail allows 250 quota units/s per user and messages.get costs 5, i.e. 50 req/s.
// Pace each account at half of that so the limit is avoided, not just recovered from.
const MIN_INTERVAL_MS = 40; // 25 requests/s per account
const MAX_ATTEMPTS = 8;

// Delay requested by Gmail: Retry-After header (seconds) or "Retry after <ISO time>" in the message.
function serverDelayMs(e) {
  const h = e?.response?.headers;
  const header = typeof h?.get === 'function' ? h.get('retry-after') : h?.['retry-after'];
  if (header && !Number.isNaN(Number(header))) return Number(header) * 1000;
  const at = /Retry after (\S+)/i.exec(e?.response?.data?.error?.message || '')?.[1];
  const ms = at ? Date.parse(at) - Date.now() : NaN;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

export function createPacer(minIntervalMs = MIN_INTERVAL_MS) {
  const nextAt = new Map(); // email -> earliest time of the next request
  return {
    // Reserves the next slot of the account and waits for it.
    async wait(email) {
      const now = Date.now();
      const slot = Math.max(now, nextAt.get(email) || 0);
      nextAt.set(email, slot + minIntervalMs);
      if (slot > now) await sleep(slot - now);
    },
    // Pauses all requests of the account (shared by all concurrent workers).
    pause(email, ms) {
      nextAt.set(email, Math.max(nextAt.get(email) || 0, Date.now() + ms));
    },
  };
}

// Paced requests; on transient errors and rate limits the whole account backs off
// exponentially (with jitter), at least as long as Gmail asks.
export async function withRetry(pacer, email, fn, attempts = MAX_ATTEMPTS, baseMs = 1000) {
  for (let i = 0; ; i++) {
    await pacer.wait(email);
    try {
      return await fn();
    } catch (e) {
      if (i + 1 >= attempts || !isRetryable(e)) throw e;
      pacer.pause(email, Math.max(serverDelayMs(e), Math.min(60000, baseMs * 2 ** i) + Math.random() * baseMs));
    }
  }
}

// Gmail scope that allows changing labels (V0.2 "Vyřízeno", engine only). It is requested only with
// `inboxWrite`; the test tool stays strictly read-only (gmail.readonly, GET only).
export const MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

// Gmail access for several accounts. Without `inboxWrite` the only HTTP method used is GET. With it, the single
// write is setInbox(): adding or removing the INBOX label of one message (POST messages/{id}/modify), nothing else.
export function createGmail(config, store, { inboxWrite = false } = {}) {
  const pendingStates = new Map(); // state -> expiry
  const clients = new Map(); // email -> OAuth2Client
  const status = new Map(); // email -> 'ok' | 'needs_reauth' | technical error
  const pacer = createPacer();

  const newClient = () => new OAuth2Client(config.clientId, config.clientSecret, config.redirectUri);

  function saveTokens(email, tokens) {
    const all = store.readTokens();
    // Google omits refresh_token on access-token refreshes; keep the stored one.
    all[email] = { ...all[email], ...tokens, refresh_token: tokens.refresh_token || all[email]?.refresh_token };
    store.writeTokens(all);
  }

  function clientFor(email) {
    if (!clients.has(email)) {
      const tokens = store.readTokens()[email];
      if (!tokens) throw Object.assign(new Error('unknown account'), { reason: 'unknown_account' });
      const c = newClient();
      c.setCredentials(tokens);
      c.on('tokens', (t) => saveTokens(email, t));
      clients.set(email, c);
    }
    return clients.get(email);
  }

  async function get(email, path, params) {
    try {
      const res = await withRetry(pacer, email, () => clientFor(email).request({ url: `${API}${path}`, method: 'GET', params }));
      status.set(email, 'ok');
      return res.data;
    } catch (e) {
      if (techError(e).includes('invalid_grant')) status.set(email, 'needs_reauth');
      throw e;
    }
  }

  return {
    configured: Boolean(config.clientId && config.clientSecret),

    authUrl(loginHint) {
      const state = crypto.randomBytes(24).toString('hex');
      const now = Date.now();
      for (const [s, exp] of pendingStates) if (exp < now) pendingStates.delete(s);
      pendingStates.set(state, now + STATE_TTL_MS);
      return newClient().generateAuthUrl({
        access_type: 'offline', // refresh token survives restarts
        prompt: 'consent select_account', // always a refresh token + account chooser
        scope: inboxWrite ? [SCOPE, MODIFY_SCOPE] : [SCOPE],
        state,
        ...(loginHint ? { login_hint: loginHint } : {}),
      });
    },

    async handleCallback({ state, code, error }) {
      const exp = pendingStates.get(state);
      pendingStates.delete(state); // single use
      if (!exp || exp < Date.now()) throw new Error('Invalid or expired OAuth state');
      if (error) throw new Error(`Google returned: ${error}`);
      if (!code) throw new Error('Missing authorization code');

      const c = newClient();
      const { tokens } = await c.getToken(code);
      if (!String(tokens.scope || '').split(' ').includes(SCOPE)) throw new Error('gmail.readonly scope was not granted');
      c.setCredentials(tokens);
      const profile = (await c.request({ url: `${API}/profile` })).data;
      const email = profile.emailAddress;
      saveTokens(email, tokens);
      clients.delete(email);
      status.set(email, 'ok');
      return email;
    },

    accountIds: () => Object.keys(store.readTokens()).sort(),

    // Whether the stored grant of the account allows setInbox() (gmail.modify); older grants are read-only.
    canWriteInbox: (email) => inboxWrite && String(store.readTokens()[email]?.scope || '').split(' ').includes(MODIFY_SCOPE),

    // The only mutation: INBOX on (true) or off (false) for one message. Labels, read state and content stay untouched.
    async setInbox(email, id, inInbox) {
      if (!inboxWrite) throw Object.assign(new Error('inbox write not enabled'), { reason: 'insufficient_scope' });
      const data = inInbox ? { addLabelIds: ['INBOX'] } : { removeLabelIds: ['INBOX'] };
      try {
        const res = await withRetry(pacer, email, () => clientFor(email).request({
          url: `${API}/messages/${encodeURIComponent(id)}/modify`, method: 'POST', data,
        }));
        status.set(email, 'ok');
        return { labelIds: res.data?.labelIds || [] };
      } catch (e) {
        if (techError(e).includes('invalid_grant')) status.set(email, 'needs_reauth');
        throw e;
      }
    },
    statusOf: (email) => status.get(email) || 'unchecked',

    // Verifies that the stored refresh token still works (cheap profile call).
    async checkAccount(email) {
      try {
        await get(email, '/profile');
      } catch (e) {
        if (status.get(email) !== 'needs_reauth') status.set(email, techError(e));
      }
      return status.get(email);
    },

    listIds: (email, q, pageToken) =>
      get(email, '/messages', { q, maxResults: 500, ...(pageToken ? { pageToken } : {}) }).then((d) => ({
        ids: (d.messages || []).map((m) => m.id),
        nextPageToken: d.nextPageToken,
      })),

    // Labels, internalDate and only the Subject header (for the subject exclusion rule in cache.js).
    getMetadata: (email, id) =>
      get(email, `/messages/${encodeURIComponent(id)}`, { format: 'metadata', metadataHeaders: 'Subject' }),

    getFull: (email, id) => get(email, `/messages/${encodeURIComponent(id)}`, { format: 'full' }),

    // Mailbox address and its current historyId (the starting point of an incremental sync).
    getProfile: (email) =>
      get(email, '/profile').then((d) => ({ emailAddress: d.emailAddress, historyId: String(d.historyId) })),

    // One page of the mailbox history after startHistoryId. Every event type is a candidate
    // (messagesAdded, labelsAdded, labelsRemoved): a message can become inbound by leaving Spam.
    // Ids are de-duplicated in order. An expired cursor is HTTP 404 and propagates as an error
    // with response.status 404; the caller recovers with a full rescan.
    listHistory: (email, startHistoryId, pageToken) =>
      get(email, '/history', { startHistoryId, maxResults: 500, ...(pageToken ? { pageToken } : {}) }).then((d) => {
        const ids = new Set();
        for (const h of d.history || []) {
          for (const kind of ['messagesAdded', 'labelsAdded', 'labelsRemoved']) {
            for (const e of h[kind] || []) if (e?.message?.id) ids.add(e.message.id);
          }
        }
        return { ids: [...ids], historyId: String(d.historyId), nextPageToken: d.nextPageToken };
      }),
  };
}
