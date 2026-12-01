// REST + SSE client of the engine API (architecture doc §12). Types come from the engine as `import type` only.
import type {
  AuthDetailDto, AuthMessageDto, BootstrapDto, DoneMessageDto, DoneMessageState, DoneStateDto, IncomingDto, EditionListItem, EditionView, ErrorCode, ExplanationDto, ExplanationKind, FeedbackInput,
  ApplyResultDto, CalibrationFeedbackDto, CalibrationProposalDto, LinkResolveDto, PolicyOverviewDto, PolicyVersionDto,
  PolicyVersionTextDto, ResearchDto, ResearchStateDto,
  SavedItemDto, ServerEvent,
  SourceDetailDto, SourceRow, StatusDto, UnsubscribeOptionDto,
} from '../../src/types.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | null;
  constructor(status: number, message: string, code: ErrorCode | null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface Api {
  status(): Promise<StatusDto>;
  editions(): Promise<EditionListItem[]>;
  edition(id: number): Promise<EditionView>;
  sources(id: number): Promise<SourceRow[]>;
  source(id: number, ref: string): Promise<SourceDetailDto>;
  triggerEdition(): Promise<{ buildId: number }>;
  syncNow(): Promise<StatusDto>;
  authMessages(): Promise<AuthMessageDto[]>;
  authDetail(account: string, gmailId: string): Promise<AuthDetailDto>;
  feedback(input: FeedbackInput): Promise<{ id: number }>;
  feedbackList(editionId: number): Promise<FeedbackInput[]>;
  bootstrap(): Promise<BootstrapDto>;
  bootstrapScan(): Promise<BootstrapDto>;
  bootstrapBoundary(boundary: number, reportSha256: string): Promise<BootstrapDto>;
  saved(): Promise<SavedItemDto[]>;
  save(editionId: number, itemId: string): Promise<SavedItemDto>;
  // research: 'delete' also deletes the item's research incl. its conversation (explicitly confirmed by the reader).
  unsave(editionId: number, itemId: string, research?: 'delete'): Promise<{ removed: boolean; researchRemoved?: boolean }>;
  savedSource(editionId: number, itemId: string, ref: string): Promise<SourceDetailDto>;
  // Korekce odkazů: the target of a link of the HTML part, verified against the original; only on a click.
  resolveLink(editionId: number, ref: string, itemId: string): Promise<LinkResolveDto>;
  // V0.2 "Odhlášení newsletteru": the offer only reads the DB; the target is verified against the original on a click.
  unsubscribeOptions(editionId: number, itemId: string): Promise<UnsubscribeOptionDto[]>;
  resolveUnsubscribe(editionId: number, itemId: string, ref: string): Promise<LinkResolveDto>;
  // V0.2 "Zjisti víc": every call on an explicit click; reading never starts a research.
  researchList(): Promise<ResearchStateDto[]>;
  research(editionId: number, itemId: string): Promise<ResearchDto>;
  startResearch(editionId: number, itemId: string): Promise<ResearchDto>;
  askResearch(editionId: number, itemId: string, question: string, source: 'suggested' | 'custom'): Promise<ResearchDto>;
  cancelResearch(editionId: number, itemId: string): Promise<ResearchDto>;
  retryResearch(editionId: number, itemId: string): Promise<ResearchDto>;
  // V0.2 "Vysvětli": the list only reads; explain answers from storage or generates on the reader's click (waits for it).
  explanations(editionId: number, itemId: string): Promise<ExplanationDto[]>;
  explain(editionId: number, itemId: string, kind: ExplanationKind, subject: string): Promise<ExplanationDto>;
  // V0.2 "Vyřízeno": the list only reads; mark / undo change the INBOX label of the item's sources (explicit click only).
  doneList(editionId: number): Promise<DoneStateDto[]>;
  markDone(editionId: number, itemId: string): Promise<DoneStateDto>;
  undoDone(editionId: number, itemId: string): Promise<DoneStateDto>;
  // V0.2 "Příchozí pošta": messages in no edition yet; handling one message (INBOX off / back on, explicit click only).
  incoming(): Promise<IncomingDto>;
  doneMessages(): Promise<DoneMessageDto[]>;
  markMessage(account: string, gmailId: string): Promise<DoneMessageState>;
  undoMessage(account: string, gmailId: string): Promise<DoneMessageState>;
  // V0.2 "Kalibrace redakce": reading never calls a model; every mutation is an explicit click of the reader.
  policy(): Promise<PolicyOverviewDto>;
  policyVersion(id: number): Promise<PolicyVersionTextDto>;
  revertVersion(id: number): Promise<PolicyVersionDto>;
  analyzePolicy(): Promise<{ runId: number }>;
  acceptProposal(id: number): Promise<CalibrationProposalDto>;
  unacceptProposal(id: number): Promise<CalibrationProposalDto>;
  rejectProposal(id: number, reason?: string): Promise<CalibrationProposalDto>;
  rebaseProposal(id: number): Promise<CalibrationProposalDto>;
  editProposal(id: number, text: string): Promise<CalibrationProposalDto>;
  applyProposals(ids: number[]): Promise<ApplyResultDto>;              // 200 also when refused (problems)
  confirmNoChange(feedbackId: number): Promise<CalibrationFeedbackDto>;
  reopenFeedback(feedbackId: number): Promise<CalibrationFeedbackDto>;
}

async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, fetchFn: typeof fetch = fetch): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } };
  if (body !== undefined) {
    init.headers = { accept: 'application/json', 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetchFn(path, init);
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!res.ok) {
    const e = (data ?? {}) as { error?: unknown; code?: unknown };
    throw new ApiError(res.status, typeof e.error === 'string' ? e.error : `HTTP ${res.status}`,
      typeof e.code === 'string' ? (e.code as ErrorCode) : null);
  }
  return data as T;
}

const enc = encodeURIComponent;

export function createApi(fetchFn: typeof fetch = (...a) => fetch(...a)): Api {
  const get = <T,>(p: string) => request<T>('GET', p, undefined, fetchFn);
  const post = <T,>(p: string, b: unknown) => request<T>('POST', p, b, fetchFn);
  return {
    status: () => get('/api/status'),
    editions: () => get('/api/editions'),
    edition: (id) => get(`/api/editions/${id}`),
    sources: (id) => get(`/api/editions/${id}/sources`),
    source: (id, ref) => get(`/api/editions/${id}/sources/${enc(ref)}`),
    triggerEdition: () => post('/api/editions', {}),
    syncNow: () => post('/api/sync', {}),
    authMessages: () => get('/api/auth-messages'),
    authDetail: (account, gmailId) => get(`/api/auth-messages/${enc(account)}/${enc(gmailId)}`),
    feedback: (input) => post('/api/feedback', input),
    feedbackList: (id) => get(`/api/editions/${id}/feedback`),
    bootstrap: () => get('/api/bootstrap'),
    bootstrapScan: () => post('/api/bootstrap/scan', {}),
    bootstrapBoundary: (boundary, reportSha256) => post('/api/bootstrap/boundary', { boundary, reportSha256 }),
    saved: () => get('/api/saved'),
    save: (id, itemId) => request('PUT', `/api/saved/${id}/${enc(itemId)}`, {}, fetchFn),
    unsave: (id, itemId, research) => request('DELETE', `/api/saved/${id}/${enc(itemId)}${research ? '?research=delete' : ''}`, {}, fetchFn),
    savedSource: (id, itemId, ref) => get(`/api/saved/${id}/${enc(itemId)}/sources/${enc(ref)}`),
    resolveLink: (editionId, ref, itemId) => post('/api/links/resolve', { editionId, ref, itemId }),
    unsubscribeOptions: (id, itemId) => get(`/api/unsubscribe/${id}/${enc(itemId)}`),
    resolveUnsubscribe: (id, itemId, ref) => post(`/api/unsubscribe/${id}/${enc(itemId)}`, { ref }),
    researchList: () => get('/api/research'),
    research: (id, itemId) => get(`/api/research/${id}/${enc(itemId)}`),
    startResearch: (id, itemId) => post(`/api/research/${id}/${enc(itemId)}`, {}),
    askResearch: (id, itemId, question, source) => post(`/api/research/${id}/${enc(itemId)}/questions`, { question, source }),
    cancelResearch: (id, itemId) => post(`/api/research/${id}/${enc(itemId)}/cancel`, {}),
    retryResearch: (id, itemId) => post(`/api/research/${id}/${enc(itemId)}/retry`, {}),
    explanations: (id, itemId) => get(`/api/explain/${id}/${enc(itemId)}`),
    explain: (id, itemId, kind, subject) => post(`/api/explain/${id}/${enc(itemId)}`, { kind, subject }),
    doneList: (id) => get(`/api/editions/${id}/done`),
    markDone: (id, itemId) => post(`/api/done/${id}/${enc(itemId)}`, {}),
    undoDone: (id, itemId) => request('DELETE', `/api/done/${id}/${enc(itemId)}`, {}, fetchFn),
    incoming: () => get('/api/incoming'),
    doneMessages: () => get('/api/done-messages'),
    markMessage: (account, gmailId) => post(`/api/done-message/${enc(account)}/${enc(gmailId)}`, {}),
    undoMessage: (account, gmailId) => request('DELETE', `/api/done-message/${enc(account)}/${enc(gmailId)}`, {}, fetchFn),
    policy: () => get('/api/policy'),
    policyVersion: (id) => get(`/api/policy/versions/${id}`),
    revertVersion: (id) => post(`/api/policy/versions/${id}/revert`, {}),
    analyzePolicy: () => post('/api/policy/analyze', {}),
    acceptProposal: (id) => post(`/api/policy/proposals/${id}/accept`, {}),
    unacceptProposal: (id) => post(`/api/policy/proposals/${id}/unaccept`, {}),
    rejectProposal: (id, reason) => post(`/api/policy/proposals/${id}/reject`, reason ? { reason } : {}),
    rebaseProposal: (id) => post(`/api/policy/proposals/${id}/rebase`, {}),
    editProposal: (id, text) => request('PUT', `/api/policy/proposals/${id}`, { text }, fetchFn),
    applyProposals: (ids) => post('/api/policy/apply', { proposalIds: ids }),
    confirmNoChange: (feedbackId) => post(`/api/policy/feedback/${feedbackId}/confirm`, {}),
    reopenFeedback: (feedbackId) => post(`/api/policy/feedback/${feedbackId}/reopen`, {}),
  };
}

// ── SSE ──
export const EVENT_TYPES: ReadonlyArray<ServerEvent['type']> =
  ['status', 'build', 'edition_published', 'auth_message', 'editions_expired', 'saved_changed', 'research_changed', 'done_changed',
    'policy_changed'];

/** Minimal EventSource surface, so tests can inject a fake. */
export interface EventSourceLike {
  onopen: ((ev: Event) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  addEventListener(type: string, fn: (ev: MessageEvent) => void): void;
  close(): void;
}
export type EventSourceFactory = (url: string) => EventSourceLike;
export const browserEventSource: EventSourceFactory = (url) => new EventSource(url) as unknown as EventSourceLike;

/** Parses one SSE frame. Accepts both a named event (`event: build` + data = payload) and an unnamed frame whose data is
 * the whole `{type, data}` object, so the client does not depend on how WP6 frames events. */
export function parseServerEvent(name: string | null, raw: string): ServerEvent | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (name && name !== 'message') {
    if (!EVENT_TYPES.includes(name as ServerEvent['type'])) return null;
    const v = value as { type?: unknown; data?: unknown };
    return (v && typeof v === 'object' && v.type === name && 'data' in v ? v : { type: name, data: value }) as ServerEvent;
  }
  const v = value as { type?: unknown };
  return v && typeof v === 'object' && EVENT_TYPES.includes(v.type as ServerEvent['type']) ? (value as ServerEvent) : null;
}

/** Connects to /api/events. `onResync` runs on every (re)connect: state is always recoverable from REST (doc §12). */
export function connectEvents(factory: EventSourceFactory, handlers: {
  onEvent(e: ServerEvent): void; onResync(): void; onConnection(up: boolean): void;
}): () => void {
  const es = factory('/api/events');
  let wasDown = false;
  es.onopen = () => {
    handlers.onConnection(true);
    if (wasDown) handlers.onResync();
    wasDown = false;
  };
  es.onerror = () => {
    wasDown = true;
    handlers.onConnection(false);
  };
  const dispatch = (name: string | null) => (ev: MessageEvent) => {
    const e = parseServerEvent(name, String(ev.data));
    if (e) handlers.onEvent(e);
  };
  es.onmessage = dispatch(null);
  for (const t of EVENT_TYPES) es.addEventListener(t, dispatch(t));
  return () => es.close();
}
