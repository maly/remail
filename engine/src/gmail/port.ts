import { mkdirSync } from 'node:fs';
import { createGmail } from '../../../src/gmail.js';
import { jsonFiles } from '../../../src/store.js';
import { techError } from '../../../src/util.js';
import type { EngineConfig } from '../config.ts';
import type { GmailInboxPort, GmailMeta, GmailPort } from '../types.ts';

// GmailPort over the read-only client of the test tool (src/gmail.js: OAuth, pacing, retry, GET only).
// Raw Gaxios errors never leave this module: they carry the Authorization header. Every failure is
// reduced to a GmailError with a technical, content-free message (techError).

export type GmailErrorCode = 'cursor_expired' | 'invalid_grant' | 'gmail_error' | 'not_found' | 'insufficient_scope';

export class GmailError extends Error {
  readonly code: GmailErrorCode;
  readonly status: number | null;
  readonly reason: string;               // read by techError()

  constructor(code: GmailErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = 'GmailError';
    this.code = code;
    this.status = status;
    this.reason = code;
  }
}

export const isGmailError = (e: unknown, code?: GmailErrorCode): e is GmailError =>
  e instanceof GmailError && (code === undefined || e.code === code);

// True for any error that means "the refresh token no longer works" (→ account needs_reauth).
export function isInvalidGrant(e: unknown): boolean {
  if (isGmailError(e)) return e.code === 'invalid_grant';
  const msg = e instanceof Error ? e.message : String(e);
  return msg.includes('invalid_grant') || techError(e).includes('invalid_grant');
}

// The subset of createGmail() the port needs (src/gmail.js is untyped JS).
export interface LegacyGmail {
  accountIds(): string[];
  getProfile(email: string): Promise<{ emailAddress?: string; historyId: string }>;
  listHistory(email: string, start: string, pageToken?: string):
    Promise<{ ids: string[]; historyId: string; nextPageToken?: string }>;
  listIds(email: string, q: string, pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }>;
  getMetadata(email: string, id: string): Promise<unknown>;
  getFull(email: string, id: string): Promise<unknown>;
  canWriteInbox?(email: string): boolean;                       // V0.2 "Vyřízeno" (inboxWrite)
  setInbox?(email: string, id: string, inInbox: boolean): Promise<unknown>;
}

const statusOf = (e: unknown): number | null => {
  const s = (e as { response?: { status?: unknown }; status?: unknown } | null);
  const v = s?.response?.status ?? s?.status;
  return typeof v === 'number' ? v : null;
};

function reduce(e: unknown): GmailError {
  if (e instanceof GmailError) return e;
  const msg = techError(e);
  return new GmailError(msg.includes('invalid_grant') ? 'invalid_grant' : 'gmail_error', msg, statusOf(e));
}

async function orNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (statusOf(e) === 404) return null;
    throw reduce(e);
  }
}

async function wrap<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    throw reduce(e);
  }
}

export function gmailPortFrom(gmail: LegacyGmail): GmailPort {
  return {
    accounts: () => gmail.accountIds(),

    getProfile: async (account) => ({ historyId: String((await wrap(gmail.getProfile(account))).historyId) }),

    async listHistory(account, start, pageToken) {
      try {
        return await gmail.listHistory(account, start, pageToken);
      } catch (e) {
        if (statusOf(e) === 404) throw new GmailError('cursor_expired', 'HTTP 404 history cursor expired', 404);
        throw reduce(e);
      }
    },

    listIds: (account, q, pageToken) => wrap(gmail.listIds(account, q, pageToken)),
    getMetadata: (account, id) => orNull(gmail.getMetadata(account, id)) as Promise<GmailMeta | null>,
    getFull: (account, id) => orNull(gmail.getFull(account, id)),
  };
}

// A read-only grant (or a token without gmail.modify) is HTTP 403 insufficientPermissions / ACCESS_TOKEN_SCOPE_INSUFFICIENT.
function reduceWrite(e: unknown): GmailError {
  if (e instanceof GmailError) return e;
  const msg = techError(e);
  if (statusOf(e) === 404) return new GmailError('not_found', msg, 404);
  if ((e as { reason?: unknown } | null)?.reason === 'insufficient_scope' || /insufficientPermissions|SCOPE_INSUFFICIENT/i.test(msg)) {
    return new GmailError('insufficient_scope', msg, statusOf(e));
  }
  return reduce(e);
}

// The only write access of the engine (V0.2 "Vyřízeno"): INBOX off / on for one message. Nothing else is exposed.
export function gmailInboxPortFrom(gmail: LegacyGmail): GmailInboxPort {
  const set = async (account: string, id: string, inInbox: boolean) => {
    if (!gmail.setInbox || !gmail.canWriteInbox?.(account)) {
      throw new GmailError('insufficient_scope', 'gmail.modify not granted', null);
    }
    try {
      await gmail.setInbox(account, id, inInbox);
    } catch (e) {
      throw reduceWrite(e);
    }
  };
  return {
    writable: (account) => gmail.canWriteInbox?.(account) === true,
    archive: (account, id) => set(account, id, false),
    unarchive: (account, id) => set(account, id, true),
  };
}

// The engine's own Gmail client: tokens in <ENGINE_DATA_DIR>/tokens.json (0600, atomic writes),
// OAuth app from the engine config. `gmail` also serves the OAuth routes (authUrl, handleCallback).
// Importing src/gmail.js imports src/config.js, which throws when HOST is not loopback; the
// engine never sets HOST (architecture §4).
// The engine asks for gmail.modify on top of gmail.readonly (V0.2 "Vyřízeno"); accounts granted before keep reading and
// need a new authorization only for archiving.
export function createEngineGmail(config: EngineConfig):
  { gmail: LegacyGmail & Record<string, unknown>; port: GmailPort; inbox: GmailInboxPort } {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const { readJson, writeJson } = jsonFiles(config.dataDir);
  const store = {
    readTokens: () => readJson('tokens.json', {}),
    writeTokens: (tokens: unknown) => writeJson('tokens.json', tokens),
  };
  const gmail = createGmail(
    {
      clientId: config.secrets.googleClientId ?? '',
      clientSecret: config.secrets.googleClientSecret ?? '',
      redirectUri: config.googleRedirectUri,
    },
    store,
    { inboxWrite: true },
  ) as unknown as LegacyGmail & Record<string, unknown>;
  return { gmail, port: gmailPortFrom(gmail), inbox: gmailInboxPortFrom(gmail) };
}
