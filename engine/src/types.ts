// Shared boundary types of ReMail Engine 0.1 (architecture doc §15.2).
// Frozen after WP1: only the orchestrator changes this file, and every change is mirrored in the doc.

export type Ms = number; export type Micro = number; export type SqlValue = string | number | null;
export type SectionKey = 'stalo_se' | 'potrebuje' | 'zajimave' | 'dalsi';
export type MessageState = 'pending' | 'processed' | 'processed_t20' | 'historical';
export type ContentStatus = 'ok' | 'retrying' | 'failed';
export type AccountStatus = 'unknown' | 'ok' | 'error' | 'needs_reauth';
export type CallKind = 'editor' | 'segmenter' | 'jev' | 'rerun' | 'explain' | 'calibrate';   // explain: V0.2 "Vysvětli" (schema v7); calibrate: V0.2 "Kalibrace redakce" (schema v9)
export type CallStatus = 'started' | 'ok' | 'http_error' | 'transport_error' | 'timeout' | 'aborted' | 'truncated'
  | 'invalid_json' | 'policy_denied' | 'budget_denied' | 'interrupted' | 'late';
export type BuildStatus = 'building' | 'empty' | 'failed' | 'published';
export type BuildPhase = 'sync' | 'snapshot' | 'preprocess' | 'freeze' | 'editor' | 'validate' | 'assemble' | 'publish' | 'done';
export type FailReason = 'timeout' | 'editor_error' | 'truncated' | 'invalid_output' | 'input_too_large'
  | 'budget_exhausted' | 'policy_denied' | 'interrupted' | 'integrity_error' | 'internal';
export type FallbackReason = 'not_candidate' | 'jev_missing' | 'seg_pending' | 'seg_invalid' | 'seg_error' | 'stale' | 'leak' | 'content_failed';
export type FeedbackType = 'missing' | 'underrated' | 'overrated' | 'factual_error';
export type ErrorCode = 'busy' | 'bootstrap_unresolved' | 'stale_report' | 'not_found' | 'expired' | 'bad_request' | 'conflict'
  | 'budget_exhausted' | 'unavailable';

// ── WP1: infrastructure ──
export interface Clock { now(): Ms; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void }
export interface Db {
  tx<T>(fn: () => T): T;                                   // BEGIN IMMEDIATE…COMMIT; fn is synchronous (nested = savepoint)
  get<R>(sql: string, ...p: SqlValue[]): R | undefined;
  all<R>(sql: string, ...p: SqlValue[]): R[];
  run(sql: string, ...p: SqlValue[]): { changes: number; lastInsertRowid: number };
  close(): void;
}
export interface ArtifactRef { path: string; sha256: string; bytes: number }
export interface ArtifactStore {
  writeJson(rel: string, value: unknown): ArtifactRef;      // canonical JSON, wx, fsync of the file and the directory
  writeText(rel: string, text: string): ArtifactRef;
  openStream(rel: string): { write(chunk: string): void; close(): ArtifactRef };
  read(ref: ArtifactRef): string;                           // verifies sha256, otherwise EngineError 'conflict'
}
export type Reservation = { ok: true; id: number; day: string } | { ok: false; committed: Micro; cap: Micro };
export interface BudgetDto { day: string; committedUsd: number; targetUsd: number; capUsd: number; overTarget: boolean; overrun: boolean }
export interface Budget {
  reserve(kind: CallKind, estimate: Micro): Reservation;
  settle(id: number, actual: Micro | null, source: 'billed' | 'computed' | 'zero' | null): void; // null → unknown
  today(): BudgetDto;
}
export interface EventBus { emit(e: ServerEvent): void; on(fn: (e: ServerEvent) => void): () => void }

// ── WP2: Gmail, sync, bootstrap ──
export interface GmailMeta { id: string; internalDate: string; labelIds?: string[];
  payload?: { headers?: Array<{ name: string; value: string }> } }
export interface GmailPort {
  accounts(): string[];
  getProfile(account: string): Promise<{ historyId: string }>;
  listHistory(account: string, start: string, pageToken?: string):
    Promise<{ ids: string[]; historyId: string; nextPageToken?: string }>;   // 404 → error with code 'cursor_expired'
  listIds(account: string, q: string, pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }>;
  getMetadata(account: string, id: string): Promise<GmailMeta | null>;       // null = 404
  getFull(account: string, id: string): Promise<unknown | null>;             // null = 404
}
// V0.2 "Vyřízeno": the only Gmail mutations of the engine – the INBOX label of one message off (archive) or back on
// (unarchive). Kept apart from GmailPort: sync, bootstrap, links and models only ever get the read-only port; this one
// reaches only the done service (an explicit click of the reader). Errors are GmailError (code 'not_found' for a message
// that no longer exists, 'insufficient_scope' for a read-only grant).
export interface GmailInboxPort {
  writable(account: string): boolean;                                     // the stored grant includes gmail.modify
  archive(account: string, id: string): Promise<void>;                    // removeLabelIds: ['INBOX']
  unarchive(account: string, id: string): Promise<void>;                  // addLabelIds: ['INBOX']
}
export interface AccountSyncResult { account: string; ok: boolean; mode: 'incremental' | 'rescan';
  inserted: number; status: AccountStatus; error: string | null }
export interface SyncService {
  syncAll(o?: { deadlineAt?: Ms }): Promise<AccountSyncResult[]>;          // never throws
  rescanAll(): Promise<AccountSyncResult[]>;
  retryContent(): Promise<number>;
}
export interface BootstrapDto { status: 'none' | 'imported' | 'scanned' | 'resolved'; activationFrom: Ms | null;
  t20Count: number; report: unknown | null; reportSha256: string | null; boundary: Ms | null;
  counts: Record<MessageState, number>; jevTerms: 'pending' }
export interface BootstrapService {
  importT20(dir: string, expected: Record<string, string>): BootstrapDto;   // expected: corpus → sha256
  scan(): Promise<BootstrapDto>;
  resolve(boundary: Ms, reportSha256: string): BootstrapDto;               // EngineError busy | stale_report | bad_request
  status(): BootstrapDto;
}

// ── WP3: text (pure functions) ──
export interface RawMessage { seq: number; account: string; gmailId: string; internalDate: Ms; contentStatus: ContentStatus;
  from: string; subject: string; body: string; textExtractionVersion: number }
export interface LocalLink { local: number; href: string; sensitive: boolean }
export interface PreparedMessage { seq: number; prepVersion: number; isAuth: boolean;
  from: string; subject: string; body: string; links: LocalLink[]; leak: 'ok' | 'failed' }
export interface SegmenterInput { system: string; user: string; inputSha256: string; configSha256: string; blocks: number }
export interface Snippet { k: number; start: number; end: number }        // UTF-16, half-open, in prepared.body
export type CutsCheck = { ok: true; snippets: Snippet[] } | { ok: false; errors: string[] };
// A link of the HTML part prepared for the editor (korekce odkazů): `href` stays in memory (matching with the text links
// of the message), only `id` (HMAC of the href) and the sanitized `line` reach the artifacts.
export interface PreparedHtmlLink { href: string; id: string; line: string; pieces: string[] }
export interface EditorMessageInput { n: number; raw: RawMessage; prepared: PreparedMessage;
  snippets: Snippet[] | null; fallback: FallbackReason | null; htmlLinks?: PreparedHtmlLink[] | null }
// policy (V0.2 "Kalibrace redakce"): the prompt template and profile versions the build pinned at its start; absent → the
// frozen files of engine/frozen (tests, older paths).
export interface EditorPolicy { prompt: string; promptSha256: string; profile: string; profileSha256: string }
export interface EditorInputArgs { label: string; at: Ms; accounts: string[]; unsyncedAccounts: string[];
  messages: EditorMessageInput[]; policy?: EditorPolicy }
// id: HMAC-SHA256 of the target of a link found only in the HTML part; its href is never stored ('') and is resolved
// again from the original message on an explicit request of the reader (edition/linkResolve.ts).
export interface LinkEntry { n: number; local: number; href: string; sensitive: boolean; id?: string }
// formatVersion 2: technical context of links from the HTML part (linkVersion = LINK_EXTRACTION_VERSION).
export interface InputManifest { formatVersion: 1 | 2; linkVersion?: number; prepVersion: number; promptSha256: string; schemaSha256: string;
  profileSha256: string; segConfigSha256: string;
  refs: Array<{ n: number; seq: number; account: string; gmailId: string; internalDate: Ms; from: string; subject: string;
    contentStatus: ContentStatus; snippets: Snippet[] | null; fallback: FallbackReason | null }>;
  links: Record<string, LinkEntry> }                                       // "URL17" → …
export interface EditorInput { system: string; user: string; manifest: InputManifest;
  prepared: Record<number, { from: string; subject: string; body: string }>; estTokens: number }
export interface TextPipeline {
  prepare(raw: RawMessage, o: { isAuth: boolean }): PreparedMessage;
  jevText(raw: RawMessage): { subject: string; body: string };
  segmenterInput(p: PreparedMessage): SegmenterInput;
  checkCuts(p: PreparedMessage, output: unknown): CutsCheck;
  editorInput(a: EditorInputArgs): EditorInput;
  extractAuthSecrets(raw: RawMessage): { codes: string[]; links: LocalLink[] };
  isAuthSubject(subject: string): boolean;
  readonly versions: { prep: number; format: 1 | 2; blocker: number; promptSha256: string; schemaSha256: string;
    profileSha256: string; segConfigSha256: string };
}

// ── WP4: models ──
export interface OrRequestBody { model: string; max_tokens: number; stream: true; reasoning: { effort: string };
  provider: Record<string, unknown>; response_format: unknown; usage: { include: true };
  messages: Array<{ role: 'system' | 'user'; content: string }> }
export interface OrUsage { promptTokens: number; cachedTokens: number; completionTokens: number;
  reasoningTokens: number; costUsd: number | null }
export interface OrResult { httpStatus: number | null; text: string; stopReason: string | null; usage: OrUsage | null;
  servedModel: string | null; servedProvider: string | null; serviceTier: string | null;
  error: string | null; aborted: boolean; firstTokenAt: Ms | null; finishedAt: Ms }
export interface OpenRouterPort {
  get(path: '/endpoints/zdr' | `/models/${string}/endpoints` | '/models'): Promise<unknown>;
  complete(body: OrRequestBody, o: { signal: AbortSignal; onChunk(c: string): void }): Promise<OrResult>;
}
export interface JevRequest { model: string; state: { subject: string; body: string }; questions: Record<string, unknown> }
export interface JevPort { classify(req: JevRequest, signal?: AbortSignal):
  Promise<{ model: string; answers: Record<string, unknown>; usage: unknown }> }
export interface CallCtx { buildId?: number; rerunId?: number; messageSeq?: number; signal: AbortSignal;
  artifactDir: string; isCurrent?: () => boolean }                         // false → result 'late'
export interface RunOutcome { callId: number; status: CallStatus; result: OrResult | null; output: unknown | null }
export interface ModelRunner {
  runOpenRouter(kind: 'editor' | 'segmenter' | 'rerun' | 'explain' | 'calibrate', body: OrRequestBody, ctx: CallCtx): Promise<RunOutcome>;
  runJev(req: JevRequest, ctx: { messageSeq: number; signal: AbortSignal }):
    Promise<{ callId: number; status: CallStatus; answers: Record<string, unknown> | null }>;
}
export interface Worker { start(): void; stop(): Promise<void>; kick(): void }

// ── WP5: editions ──
// terms (schema v3, V0.2 "Vysvětli"): up to five terms worth explaining; absent in outputs of older schemas.
export interface OutputItem { title: string; summary: string; detail: string; sources: string[];
  links: Array<{ label: string; ref: string }>; terms?: string[] }
export interface EditionOutputV2 { rubriky: Record<SectionKey, OutputItem[]> }
// resolve: the target is not stored; it can be opened through POST /api/links/resolve (assembler v2).
export type TextSeg = { t: 'text'; v: string } | { t: 'link'; ref: string; label: string; href: string | null; resolve?: true };
export interface ViewLink { label: string; ref: string; href: string | null; n?: number; resolve?: true }
export interface ViewSource { ref: string; n: number; k: number | null; account: string; gmailId: string;
  receivedAt: Ms; from: string; subject: string; gmailUrl: string }
// no: persistent global item number ("Položka #123", schema v5); not part of view.json, attached when read.
// terms: terms to explain (assembler v3, V0.2 "Vysvětli"); absent in editions assembled before v3.
export interface ViewItem { id: string; section: SectionKey; title: TextSeg[]; summary: TextSeg[]; detail: TextSeg[];
  sources: ViewSource[]; links: ViewLink[]; no?: number; terms?: string[] }
export interface EditionView { buildId: number; assemblerVersion: number; publishedAt: Ms; label: string;
  trigger: 'scheduled' | 'adhoc'; messageCount: number; accounts: string[];
  incompleteAccounts: Array<{ account: string; reason: string }>; unavailableCount: number;
  sections: Array<{ key: SectionKey; title: string; items: ViewItem[] }> }
export type TriggerResult = { started: true; buildId: number }
  | { started: false; code: 'busy'; buildId: number } | { started: false; code: 'bootstrap_unresolved' };
// retry: an automatic repeat of a failed build (scheduler.ts); the slot is already recorded, it is not recorded again.
export interface BuildService { trigger(kind: 'scheduled' | 'adhoc', slotUtc?: Ms, o?: { retry?: boolean }): TriggerResult;
  whenIdle(): Promise<void> }                                              // for tests and shutdown
export interface Scheduler { start(): void; stop(): void; tick(): void; nextSlot(): { utc: Ms; label: string };
  nextRetry(): { at: Ms; buildId: number } | null }
export interface Diag { replay(buildId: number): { identical: boolean; expected: string; actual: string };
  rerun(buildId: number, override?: { model?: string; effort?: string; maxTokens?: number }):
    Promise<{ rerunId: number; status: 'ok' | 'invalid' | 'failed' }>;
  // Diagnostic rebuild (korekce po vydání č. 1): the snapshot of a build with today's preprocessing, prompt and profile.
  rebuild(buildId: number): Promise<{ rerunId: number; status: 'ok' | 'invalid' | 'failed' }> }
export interface FeedbackInput { editionId: number; type: FeedbackType; itemId?: string; sourceRef?: string; comment?: string }
export interface FeedbackService { add(i: FeedbackInput): { id: number }; list(editionId: number): FeedbackInput[] }
export interface EditionListItem { id: number; publishedAt: Ms; label: string; trigger: 'scheduled' | 'adhoc';
  messageCount: number; incomplete: boolean }
export interface SourceRow extends ViewSource { citedBy: string[]; snippets: number | null }
export interface SourceDetailDto extends ViewSource { subjectSegs: TextSeg[]; body: TextSeg[];
  range: { start: number; end: number } | null }
export interface AuthMessageDto { account: string; gmailId: string; receivedAt: Ms; from: string; subject: string }
export interface AuthDetailDto extends AuthMessageDto { codes: string[];
  links: Array<{ href: string; sensitive: boolean }>; gmailUrl: string }
export interface StatusDto { serverNow: Ms;
  accounts: Array<{ account: string; status: AccountStatus; lastOkAt: Ms | null; error: string | null }>;
  pending: number; unavailable: number; historical: number; bootstrap: BootstrapDto['status'];
  activeBuild: { id: number; phase: BuildPhase; startedAt: Ms; deadlineAt: Ms } | null;
  lastFailure: { buildId: number; reason: FailReason; at: Ms; retryAt: Ms | null } | null;   // retryAt: automatic repeat
  budget: BudgetDto; nextSlot: { utc: Ms; label: string }; jevEnabled: boolean;
  research?: ResearchStatusDto;                                           // V0.2 "Zjisti víc" (absent = not composed)
  incomingRev: string }                     // V0.2 "Příchozí pošta": numbers only; changes when the incoming list or handled messages change
export interface EditionQueries { status(): StatusDto; list(): EditionListItem[];
  view(id: number): EditionView;                                           // EngineError not_found | expired
  sources(id: number): SourceRow[]; source(id: number, ref: string): SourceDetailDto;
  authMessages(): AuthMessageDto[]; authDetail(account: string, gmailId: string): AuthDetailDto;
  incoming(): IncomingDto;                                                 // V0.2 "Příchozí pošta": pending, not handled
  doneMessages(): DoneMessageDto[] }                                       // handled single messages of the last AUTH_WINDOW_H
// V0.2 "Příchozí pošta": messages that arrived and are in no edition yet. Subject and sender masked like AuthMessageDto.
export interface IncomingItemDto { account: string; gmailId: string; receivedAt: Ms; from: string; subject: string;
  auth: boolean; content: 'ok' | 'retrying' | 'failed' }
export interface IncomingDto { total: number; items: IncomingItemDto[] }   // newest first, at most 200 items
// A single handled message (done_ops.kind = 'message'), with the state of its one Gmail row.
export interface DoneMessageDto { account: string; gmailId: string; receivedAt: Ms; from: string; subject: string; auth: boolean;
  status: DoneStatus; createdAt: Ms; updatedAt: Ms; archive: DoneArchive; restore: DoneRestore | null; error: string | null;
  errorCode: DoneSourceDto['errorCode'] }
// State of a message operation without mail text (the service); queries add subject and sender.
export interface DoneMessageState { account: string; gmailId: string; status: DoneStatus; createdAt: Ms; updatedAt: Ms;
  archive: DoneArchive; restore: DoneRestore | null; error: string | null; errorCode: DoneSourceDto['errorCode'] }
// "Uloženo na později" (formerly "K návratu"): saved editorial items, identity (editionId, itemId); content comes from the edition's immutable artifacts
// and stays available after the edition itself expired.
// Opening a link whose target is not stored: the original is read from Gmail again and the target is verified by HMAC.
export type LinkResolveDto = { ok: true; href: string }
  | { ok: false; reason: 'unavailable' | 'mismatch' | 'unsafe'; gmailUrl: string | null };
export interface LinkResolver { resolve(editionId: number, ref: string, itemId?: string): Promise<LinkResolveDto> }
// V0.2 "Odhlášení newsletteru": newsletters of an item with a detected unsubscribe link, offered only in the dialog of the
// 'overrated' feedback. The target is never stored (HMAC only): resolve() reads the original again and returns it on a click;
// nothing opens or checks the target on the server, and opening it is not a confirmed unsubscription.
export interface UnsubscribeOptionDto { ref: string; from: string; source: 'header' | 'html' | 'text' }
export interface UnsubscribeService {
  options(editionId: number, itemId: string): UnsubscribeOptionDto[];     // DB only, no Gmail call
  resolve(editionId: number, itemId: string, ref: string): Promise<LinkResolveDto>;
}
export interface SavedItemDto { editionId: number; itemId: string; savedAt: Ms;
  edition: { publishedAt: Ms; label: string; trigger: 'scheduled' | 'adhoc' }; item: ViewItem }
export interface SavedService {
  list(): SavedItemDto[];                                                  // newest save first
  save(editionId: number, itemId: string): SavedItemDto;                   // idempotent; edition must be visible
  remove(editionId: number, itemId: string): { removed: boolean };         // idempotent
  source(editionId: number, itemId: string, ref: string): SourceDetailDto; // only sources of a saved item
}
export type ServerEvent =
  | { type: 'status'; data: StatusDto }
  | { type: 'build'; data: { id: number; status: BuildStatus; phase: BuildPhase; failReason?: FailReason } }
  | { type: 'edition_published'; data: { id: number; publishedAt: Ms } }
  | { type: 'auth_message'; data: { account: string; gmailId: string; receivedAt: Ms } }
  | { type: 'editions_expired'; data: { ids: number[] } }
  | { type: 'saved_changed'; data: { editionId: number; itemId: string; saved: boolean } }
  | { type: 'research_changed'; data: { editionId: number; itemId: string; status: ResearchStatus | 'deleted' } }
  | { type: 'done_changed'; data: { editionId: number; itemId: string; status: DoneStatus } }
  | { type: 'policy_changed'; data: { what: 'analysis' | 'proposal' | 'version' | 'feedback' } };

// ── V0.2 "Vyřízeno": the reader marks an item as handled; its source messages leave the Gmail Inbox (INBOX removed). ──
// The state belongs to the item (build_id, item_id), never to other items sharing a message, and lives outside the
// edition's immutable artifacts. 'done' hides the item; 'partial' / 'undo_partial' show the real state of every source.
export type DoneStatus = 'archiving' | 'done' | 'partial' | 'restoring' | 'undo_partial' | 'undone';
// removed: this operation took INBOX away; already: not in the Inbox at the time; gone: the message no longer exists.
export type DoneArchive = 'pending' | 'removed' | 'already' | 'gone' | 'failed';
// restored: INBOX back; kept: another handled item still covers the message (it takes over the restore); not_needed.
export type DoneRestore = 'restored' | 'kept' | 'not_needed' | 'failed';
export interface DoneSourceDto { ref: string; account: string; gmailId: string; archive: DoneArchive; restore: DoneRestore | null;
  error: string | null; errorCode: 'insufficient_scope' | 'invalid_grant' | 'gmail_error' | 'interrupted' | null }
export interface DoneStateDto { editionId: number; itemId: string; status: DoneStatus; createdAt: Ms; updatedAt: Ms;
  sources: DoneSourceDto[] }
export interface DoneService {
  list(editionId: number): DoneStateDto[];                                 // active operations of an edition (no Gmail call)
  // Marks the item handled, or finishes a partial operation (only the sources that are not archived yet). Idempotent.
  mark(editionId: number, itemId: string): Promise<DoneStateDto>;
  // Reverts the operation: INBOX back only where this operation removed it and no other handled item still covers the
  // message. Repeating it retries failed restores; an item that is not handled returns status 'undone'.
  undo(editionId: number, itemId: string): Promise<DoneStateDto>;
  // V0.2 "Příchozí pošta": the same for one message (any state; 404 when the engine does not know it).
  markMessage(account: string, gmailId: string): Promise<DoneMessageState>;
  undoMessage(account: string, gmailId: string): Promise<DoneMessageState>;
  listMessages(since: Ms): DoneMessageState[];                             // operations not undone, created since, newest first
}

// ── V0.2 "Zjisti víc": research of an editorial item by an isolated agent (Claude Code headless) ──
// Costs are the API list-price equivalent reported by Claude Code (OAuth subscription: nothing is billed per token).
export type ResearchStatus = 'queued' | 'running' | 'ok' | 'failed' | 'cancelled' | 'interrupted';
export interface ResearchBudgetDto { day: string; committedUsd: number; capUsd: number; maxRequestUsd: number;
  basis: 'api_list_price_equivalent' }
export interface ResearchStatusDto { enabled: boolean; available: boolean | null; active: number; budget: ResearchBudgetDto }
export interface ResearchSourceDto { title: string; url: string | null; kind: 'linked' | 'additional'; usedFor: string }
export interface ResearchTurnDto { id: number; kind: 'research' | 'followup'; question: string | null;
  questionSource: 'suggested' | 'custom' | null; status: ResearchStatus; error: string | null;
  text: string | null; sources: ResearchSourceDto[]; questions: string[]; caveats: string;
  createdAt: Ms; startedAt: Ms | null; finishedAt: Ms | null; costUsd: number | null; model: string | null }
export interface ResearchDto { editionId: number; itemId: string; itemNo?: number; title: string; createdAt: Ms;
  status: ResearchStatus; turns: ResearchTurnDto[];                        // the conversation; superseded retries left out
  canAsk: boolean; saved: boolean; budget: ResearchBudgetDto }
export interface ResearchStateDto { editionId: number; itemId: string; status: ResearchStatus; turns: number; updatedAt: Ms }
export interface ResearchService {
  list(): ResearchStateDto[];                                              // researches of accessible items
  get(editionId: number, itemId: string): ResearchDto;                     // never starts anything
  start(editionId: number, itemId: string): ResearchDto;                   // idempotent; saves the item
  ask(editionId: number, itemId: string, question: string, source: 'suggested' | 'custom'): ResearchDto;
  cancel(editionId: number, itemId: string): ResearchDto;
  retry(editionId: number, itemId: string): ResearchDto;
  remove(editionId: number, itemId: string): Promise<{ removed: boolean }>; // rows, artifacts, sandbox, agent session
  status(): ResearchStatusDto;
}

// ── V0.2 "Vysvětli": an explanation of a term of an item or an answer to the reader's question, from the model's own
// knowledge (no web, no tools), through the OpenRouter runner, policy and budget of the engine (kind 'explain').
export type ExplanationKind = 'term' | 'question';
export type ExplanationStatus = 'running' | 'ok' | 'failed';
export interface ExplanationDto { id: number; editionId: number; itemId: string; kind: ExplanationKind; subject: string;
  status: ExplanationStatus; error: string | null; answer: string | null;
  needsCurrentInfo: boolean;                                               // the answer needs current external information
  basis: 'model_knowledge';                                                // never a web search
  createdAt: Ms; finishedAt: Ms | null }
export interface ExplanationService {
  list(editionId: number, itemId: string): ExplanationDto[];               // never calls a model
  // A stored answer is returned without a call; a running one is joined; a failed one is generated again.
  explain(editionId: number, itemId: string, kind: ExplanationKind, subject: string): Promise<ExplanationDto>;
}

// ── V0.2 "Kalibrace redakce" (zadání .devdoc/ReMail_V0.2_Kalibrace_redakce_zadani.md): the reader evaluates collected
// feedback inside ReMail. An analyst model (kind 'calibrate', on an explicit click) proposes exact, minimal changes of the
// profile or the editor prompt; the engine applies them only after the reader approved them, as a NEW immutable version.
// Versions live in SQLite (policy_versions); the frozen files of engine/frozen seed the first versions. A build pins the
// active versions at its start (builds.prompt_version_id / profile_version_id) and uses them in its freeze.
export type PolicyDoc = 'prompt' | 'profile';
export type PolicyOrigin = 'frozen' | 'approved' | 'revert';
export interface PolicyVersionRef { id: number; doc: PolicyDoc; label: string }
export interface PolicyVersionDto extends PolicyVersionRef { sha256: string; parentId: number | null; origin: PolicyOrigin;
  frozenFile: string | null;                                               // origin 'frozen': the file of engine/frozen
  revertOf: number | null;                                                 // origin 'revert': the version whose text it restores
  createdAt: Ms; active: boolean;
  revertable: boolean;                                                     // revert() accepts it (prompts v2–v4 do not match the editor schema v3)
  proposalIds: number[]; feedbackIds: number[] }                           // approved proposals and their feedback
export interface PolicyVersionTextDto extends PolicyVersionDto { text: string }
// unanalyzed: no verdict yet (or the reader asked for a new analysis); analyzed: verdict, not closed;
// closed: a confirmed "no change" verdict, or every proposal based on it was decided (applied or rejected).
export type FeedbackState = 'unanalyzed' | 'analyzed' | 'closed';
export type CalibrationConclusion = 'profile' | 'prompt' | 'both' | 'no_change';
export interface CalibrationVerdictDto { runId: number; conclusion: CalibrationConclusion; reason: string; confirmedAt: Ms | null }
export interface CalibrationFeedbackDto { id: number; editionId: number; editionLabel: string; publishedAt: Ms | null;
  type: FeedbackType; comment: string | null; createdAt: Ms;
  itemId: string | null; itemNo: number | null; itemTitle: string | null;  // item feedback (title as plain text)
  sourceRef: string | null; sourceSubject: string | null;                  // 'missing': the source of the edition
  promptVersion: PolicyVersionRef | null; profileVersion: PolicyVersionRef | null;   // versions the edition was built with
  state: FeedbackState; verdict: CalibrationVerdictDto | null; proposalIds: number[] }
export type ProposalStatus = 'pending' | 'accepted' | 'rejected' | 'applied';
export interface CalibrationProposalDto { id: number; runId: number; doc: PolicyDoc; baseVersion: PolicyVersionRef;
  title: string; rationale: string; feedbackIds: number[];
  original: string;                                                        // exact passage of the base version
  proposed: string;                                                        // as the analyst proposed it
  edited: string | null;                                                   // the reader's edit (wins over proposed)
  benefit: string; risks: string; status: ProposalStatus;
  stale: boolean;                                                          // base version is no longer the active one
  createdAt: Ms; decidedAt: Ms | null; rejectReason: string | null; appliedVersionId: number | null }
export type CalibrationRunStatus = 'running' | 'ok' | 'failed';
export interface CalibrationRunDto { id: number; status: CalibrationRunStatus; error: string | null;   // technical code only
  summary: string | null; createdAt: Ms; finishedAt: Ms | null;
  analystPrompt: string;                                                   // version of the analyst system prompt
  promptVersion: PolicyVersionRef; profileVersion: PolicyVersionRef;       // active versions the analysis saw
  feedbackIds: number[]; proposalIds: number[];
  discarded: Array<{ title: string; reason: string }>;                     // proposals refused by validation
  model: string | null; costUsd: number | null; latencyMs: number | null; inputTokens: number | null; outputTokens: number | null }
export interface PolicyOverviewDto { active: { prompt: PolicyVersionTextDto; profile: PolicyVersionTextDto };
  versions: PolicyVersionDto[];                                            // newest first, both documents
  feedback: CalibrationFeedbackDto[];                                      // newest first, all states
  proposals: CalibrationProposalDto[];                                     // newest first, all states
  runs: CalibrationRunDto[];                                               // newest first
  analyzing: boolean; analyzable: number }                                 // feedback the next analysis would take
export type ApplyProblem = { proposalId: number;
  reason: 'not_accepted' | 'stale' | 'not_found_in_base' | 'conflict' | 'placeholders' | 'no_change'; withId?: number };
export type ApplyResultDto = { applied: true; versions: PolicyVersionDto[] } | { applied: false; problems: ApplyProblem[] };
export interface PolicyService {
  overview(): PolicyOverviewDto;                                           // never calls a model
  version(id: number): PolicyVersionTextDto;
  analyze(): { runId: number };          // explicit click; runs in the background; busy while one runs; bad_request if nothing to analyze
  accept(id: number): CalibrationProposalDto;
  unaccept(id: number): CalibrationProposalDto;
  edit(id: number, text: string): CalibrationProposalDto;                  // pending/accepted only; sets `edited`
  reject(id: number, reason?: string): CalibrationProposalDto;
  rebase(id: number): CalibrationProposalDto;                              // explicit: move a stale proposal onto the active version
  apply(ids: number[]): ApplyResultDto;                                    // all-or-nothing; never applies stale or conflicting ones
  confirmNoChange(feedbackId: number): CalibrationFeedbackDto;
  reopen(feedbackId: number): CalibrationFeedbackDto;                      // the reader disagrees: back to unanalyzed
  revert(versionId: number): PolicyVersionDto;                             // new version with the text of an older one
}
