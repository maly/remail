import { GmailError } from '../../src/gmail/port.ts';
import type { GmailInboxPort, GmailMeta, GmailPort } from '../../src/types.ts';

// In-memory Gmail for engine tests (never the network). Per account: messages with labels, a
// monotonic historyId and a history log, Gmail-like list/history paging, error injection and a
// log of every call. Reads are 'GET'; the only writes are archive / unarchive (V0.2 "Vyřízeno", 'POST' modify of INBOX),
// reachable only through `inbox` (a GmailInboxPort), never through the GmailPort itself.

export interface FakeMessage {
  id: string;
  internalDate: number;
  labelIds?: string[];
  from?: string;
  subject?: string;
  body?: string;
  html?: string;                          // with it, getFull returns multipart/alternative (text/plain + text/html)
  headers?: Array<{ name: string; value: string }>;   // extra headers of getFull (e.g. List-Unsubscribe)
}
type Stored = Required<Omit<FakeMessage, 'html' | 'headers'>> & { html?: string; headers?: Array<{ name: string; value: string }> };

type Op = 'getProfile' | 'listHistory' | 'listIds' | 'getMetadata' | 'getFull' | 'archive' | 'unarchive';
export type FakeFailure = 'http500' | 'invalid_grant' | 'cursor_expired' | 'insufficient_scope';

interface HistoryEvent { historyId: number; id: string; kind: 'messagesAdded' | 'labelsAdded' | 'labelsRemoved' }

interface Box {
  messages: Map<string, Stored>;
  historyId: number;
  log: HistoryEvent[];
  minHistoryId: number;                   // listHistory with an older start → cursor_expired
}

export interface FakeCall { method: 'GET' | 'POST'; op: Op; account: string; id?: string }

const toError = (f: FakeFailure): GmailError =>
  f === 'invalid_grant' ? new GmailError('invalid_grant', 'HTTP 400 invalid_grant', 400)
    : f === 'cursor_expired' ? new GmailError('cursor_expired', 'HTTP 404 history cursor expired', 404)
      : f === 'insufficient_scope' ? new GmailError('insufficient_scope', 'HTTP 403 insufficientPermissions', 403)
        : new GmailError('gmail_error', 'HTTP 500 backendError', 500);

export class FakeGmail implements GmailPort {
  readonly calls: FakeCall[] = [];
  pageSize = 2;
  // Called after each listIds page (e.g. to deliver mail "during" a rescan).
  onListIds: ((account: string, page: number) => void) | null = null;
  #boxes = new Map<string, Box>();
  #failures: Array<{ account: string; op: Op; id?: string; error: FakeFailure; times: number }> = [];

  constructor(accounts: string[] = [], startHistoryId = 1000) {
    for (const a of accounts) this.addAccount(a, startHistoryId);
  }

  addAccount(account: string, startHistoryId = 1000): void {
    this.#boxes.set(account, { messages: new Map(), historyId: startHistoryId, log: [], minHistoryId: 0 });
  }

  #box(account: string): Box {
    const b = this.#boxes.get(account);
    if (!b) throw new GmailError('gmail_error', 'unknown account', null);
    return b;
  }

  #event(account: string, id: string, kind: HistoryEvent['kind']): void {
    const b = this.#box(account);
    b.historyId += 3;   // monotonic, not contiguous (like Gmail)
    b.log.push({ historyId: b.historyId, id, kind });
  }

  // New mail (or mail moved into the mailbox): a messagesAdded event.
  deliver(account: string, m: FakeMessage): void {
    const b = this.#box(account);
    b.messages.set(m.id, {
      labelIds: ['INBOX', 'UNREAD'], from: 'Odesílatel <o@example.test>', subject: `Předmět ${m.id}`, body: `Tělo ${m.id}`, ...m,
    });
    this.#event(account, m.id, 'messagesAdded');
  }

  // Present in the mailbox without any history event (mail that existed before the cursor).
  seed(account: string, m: FakeMessage): void {
    const b = this.#box(account);
    b.messages.set(m.id, {
      labelIds: ['INBOX'], from: 'Odesílatel <o@example.test>', subject: `Předmět ${m.id}`, body: `Tělo ${m.id}`, ...m,
    });
  }

  addLabels(account: string, id: string, labels: string[]): void {
    const m = this.#box(account).messages.get(id)!;
    m.labelIds = [...new Set([...m.labelIds, ...labels])];
    this.#event(account, id, 'labelsAdded');
  }

  removeLabels(account: string, id: string, labels: string[]): void {
    const m = this.#box(account).messages.get(id)!;
    m.labelIds = m.labelIds.filter((l) => !labels.includes(l));
    this.#event(account, id, 'labelsRemoved');
  }

  remove(account: string, id: string): void {
    this.#box(account).messages.delete(id);
  }

  // Invalidates every cursor up to now (Gmail keeps history for about a week).
  expireHistory(account: string): void {
    const b = this.#box(account);
    b.minHistoryId = b.historyId + 1;
  }

  historyIdOf(account: string): string {
    return String(this.#box(account).historyId);
  }

  // The next `times` calls of `op` (optionally for one message id) fail with `error`.
  fail(account: string, op: Op, error: FakeFailure, o: { id?: string; times?: number } = {}): void {
    this.#failures.push({ account, op, id: o.id, error, times: o.times ?? 1 });
  }

  count(op: Op, account?: string): number {
    return this.calls.filter((c) => c.op === op && (account === undefined || c.account === account)).length;
  }

  // No network (e.g. right after the computer wakes up): every call fails like a DNS error, nothing reaches the mailbox.
  offline = false;

  #enter(op: Op, account: string, id?: string): void {
    const method = op === 'archive' || op === 'unarchive' ? 'POST' : 'GET';
    this.calls.push({ method, op, account, ...(id !== undefined ? { id } : {}) });
    if (this.offline) throw new GmailError('gmail_error', 'getaddrinfo ENOTFOUND gmail.googleapis.com', null);
    const f = this.#failures.find((x) => x.account === account && x.op === op && (x.id === undefined || x.id === id) && x.times > 0);
    if (f) {
      f.times--;
      throw toError(f.error);
    }
    this.#box(account);
  }

  accounts(): string[] {
    return [...this.#boxes.keys()].sort();
  }

  labelsOf(account: string, id: string): string[] {
    return [...(this.#box(account).messages.get(id)?.labelIds ?? [])];
  }

  // Accounts whose grant is read-only (no gmail.modify): archive / unarchive refuse them before any request.
  readonly readOnly = new Set<string>();

  // The write port of V0.2 "Vyřízeno": INBOX off / on, a missing message is 404 (GmailError 'not_found').
  readonly inbox: GmailInboxPort = {
    writable: (account) => this.#boxes.has(account) && !this.readOnly.has(account),
    archive: (account, id) => this.#setInbox('archive', account, id, false),
    unarchive: (account, id) => this.#setInbox('unarchive', account, id, true),
  };

  async #setInbox(op: 'archive' | 'unarchive', account: string, id: string, on: boolean): Promise<void> {
    if (this.readOnly.has(account)) throw new GmailError('insufficient_scope', 'gmail.modify not granted', null);
    this.#enter(op, account, id);
    if (!this.#box(account).messages.has(id)) throw new GmailError('not_found', 'HTTP 404 notFound', 404);
    if (on) this.addLabels(account, id, ['INBOX']);
    else this.removeLabels(account, id, ['INBOX']);
  }

  async getProfile(account: string): Promise<{ historyId: string }> {
    this.#enter('getProfile', account);
    return { historyId: this.historyIdOf(account) };
  }

  async listHistory(account: string, start: string, pageToken?: string):
    Promise<{ ids: string[]; historyId: string; nextPageToken?: string }> {
    this.#enter('listHistory', account);
    const b = this.#box(account);
    const s = Number(start);
    if (s < b.minHistoryId) throw toError('cursor_expired');
    const events = b.log.filter((e) => e.historyId > s);
    const offset = Number(pageToken ?? 0);
    const page = events.slice(offset, offset + this.pageSize);
    const ids = [...new Set(page.map((e) => e.id))];
    const next = offset + this.pageSize < events.length ? String(offset + this.pageSize) : undefined;
    return { ids, historyId: String(b.historyId), ...(next ? { nextPageToken: next } : {}) };
  }

  // Gmail-like: newest first, SPAM/TRASH hidden, honours -in:sent / -in:drafts and after:/before: (seconds).
  async listIds(account: string, q: string, pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }> {
    this.#enter('listIds', account);
    const b = this.#box(account);
    const after = Number(/after:(\d+)/.exec(q)?.[1] ?? -Infinity) * 1000;
    const beforeM = /before:(\d+)/.exec(q)?.[1];
    const before = beforeM ? Number(beforeM) * 1000 : Infinity;
    const all = [...b.messages.values()]
      .filter((m) => !m.labelIds.some((l) => l === 'SPAM' || l === 'TRASH'))
      .filter((m) => !(q.includes('-in:sent') && m.labelIds.includes('SENT')))
      .filter((m) => !(q.includes('-in:drafts') && m.labelIds.includes('DRAFT')))
      .filter((m) => m.internalDate > after && m.internalDate < before)
      .sort((x, y) => y.internalDate - x.internalDate || (x.id < y.id ? -1 : 1));
    const offset = Number(pageToken ?? 0);
    const ids = all.slice(offset, offset + this.pageSize).map((m) => m.id);
    const next = offset + this.pageSize < all.length ? String(offset + this.pageSize) : undefined;
    this.onListIds?.(account, offset / this.pageSize);
    return { ids, ...(next ? { nextPageToken: next } : {}) };
  }

  async getMetadata(account: string, id: string): Promise<GmailMeta | null> {
    this.#enter('getMetadata', account, id);
    const m = this.#box(account).messages.get(id);
    if (!m) return null;
    return {
      id, internalDate: String(m.internalDate), labelIds: [...m.labelIds],
      payload: { headers: [{ name: 'Subject', value: m.subject }] },
    };
  }

  async getFull(account: string, id: string): Promise<unknown | null> {
    this.#enter('getFull', account, id);
    const m = this.#box(account).messages.get(id);
    if (!m) return null;
    const headers = [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }, ...(m.headers ?? [])];
    const part = (mimeType: string, text: string) => ({ mimeType, body: { data: Buffer.from(text, 'utf8').toString('base64url') } });
    return {
      id,
      internalDate: String(m.internalDate),
      labelIds: [...m.labelIds],
      payload: m.html === undefined
        ? { ...part('text/plain', m.body), headers }
        : { mimeType: 'multipart/alternative', headers, parts: [part('text/plain', m.body), part('text/html', m.html)] },
    };
  }
}
