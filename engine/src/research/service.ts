import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { EngineError } from '../errors.ts';
import { getBuild, type BuildRow } from '../edition/freeze.ts';
import { withItemNumber } from '../edition/items.ts';
import type { ReadableArtifacts } from '../edition/publish.ts';
import { readBuildView, readPrepared } from '../edition/queries.ts';
import { ITEM_ID } from '../edition/saved.ts';
import type { ResearchConfig } from '../config.ts';
import type {
  ArtifactRef, Clock, Db, EventBus, LinkResolver, ResearchDto, ResearchService, ResearchSourceDto, ResearchStateDto, ResearchStatus,
  ResearchStatusDto, ResearchTurnDto, SavedService, TextSeg, ViewItem,
} from '../types.ts';
import {
  claudeArgs, claudeConfigDir, parseStream, RESEARCH_PROMPT_SHA256, RESEARCH_PROMPT_VERSION, sessionProjectDir, type ParsedRun,
  type ResearchAgentPort,
} from './agent.ts';
import { createResearchBudget, type ResearchBudget } from './budget.ts';
import { buildResearchInput, followupPrompt, MAX_QUESTION } from './input.ts';
import { privateTerms, scrubText, UncleanInputError } from './sanitize.ts';

// V0.2 "Zjisti víc" (zadání .devdoc/ReMail_V0.2_Zjisti_vic_zadani.md): research of an editorial item on the reader's
// explicit request, by the isolated research agent (agent.ts). Runs asynchronously in its own processes, beside and
// independent of builds, sync, Jev and the editor; its own daily budget (budget.ts).
//
// - One research per item (UNIQUE build_id, item_id); start() is idempotent and saves the item ("Uloženo na později").
//   Opening the panel only reads (get), it never starts anything.
// - At most one active request per conversation (unique partial index), at most RESEARCH_CONCURRENCY processes overall;
//   the rest waits as 'queued'.
// - Every request is a row of research_turns with its status, structured output and metrics; the exact agent input and
//   the event stream are artifacts. A retry adds a new row that supersedes the failed one in the conversation.
// - Restart: requests left 'queued'/'running' by an earlier process are marked 'interrupted' (retry is possible).
// - Visibility: a research is readable while its item is (saved, or the edition within EDITION_TTL_H).
// - remove(): rows, artifacts, the sandbox and the local Claude Code session; never mail, never the provider's data.
//   The content-free budget ledger stays.

export interface ResearchDeps {
  db: Db;
  clock: Clock;
  bootId: string;
  artifacts: ReadableArtifacts & { absPath(rel: string): string };
  events: Pick<EventBus, 'emit'>;
  saved: Pick<SavedService, 'save'>;
  links: LinkResolver | null;
  agent: ResearchAgentPort;
  config: ResearchConfig;
  editionTtlH: number;
  dataDir: string;
  onError?(e: unknown): void;
}

export interface EngineResearchService extends ResearchService {
  readonly budget: ResearchBudget;
  remove(editionId: number, itemId: string): Promise<{ removed: boolean }>;
  start(editionId: number, itemId: string): ResearchDto;
  checkAvailability(): Promise<boolean>;
  sweep(): number;                          // removes kept researches whose item is no longer reachable
  whenIdle(): Promise<void>;                // all running requests settled (tests, shutdown)
  stop(): Promise<void>;
  diag(limit?: number): unknown[];
}

interface ResearchRow { id: number; build_id: number; item_id: string; view_sha256: string; session_id: string | null;
  created_at: number; updated_at: number }
interface TurnRow { id: number; research_id: number; kind: 'research' | 'followup'; question: string | null;
  question_source: 'suggested' | 'custom' | null; retry_of: number | null; status: ResearchStatus; error: string | null;
  output_json: string | null; session_id: string | null; model: string | null; budget_id: number | null; max_budget_micro: number;
  cost_micro: number | null; session_cost_micro: number | null; created_at: number; started_at: number | null;
  spawned_at: number | null; finished_at: number | null }

interface StoredOutput { text: string; sources: ResearchSourceDto[]; questions: string[]; caveats: string }

const H = 3_600_000;
const ACTIVE: readonly ResearchStatus[] = ['queued', 'running'];
const RETRYABLE: readonly ResearchStatus[] = ['failed', 'cancelled', 'interrupted'];
const LINK_RESOLVE_TIMEOUT_MS = 30_000;
const MAX_TEXT = 20_000;

const cap = (s: unknown, n: number): string => (typeof s === 'string' ? s.slice(0, n) : '');

// Only http(s) URLs of the agent's sources are kept; everything else becomes plain text (url null).
function safeUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2048 || /[\u0000- \u007f-\u009f]/.test(v)) return null;
  try {
    const u = new URL(v);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

// Structured output of the CLI → the stored shape. null = it does not match the schema.
export function normalizeOutput(kind: 'research' | 'followup', o: unknown): StoredOutput | null {
  if (!o || typeof o !== 'object') return null;
  const x = o as Record<string, unknown>;
  const text = kind === 'research' ? x.summary : x.answer;
  if (typeof text !== 'string' || !text.trim() || !Array.isArray(x.sources) || !Array.isArray(x.questions)) return null;
  const questions = x.questions.filter((q): q is string => typeof q === 'string' && q.trim() !== '').map((q) => cap(q.trim(), 500));
  if (questions.length !== 3) return null;
  const sources: ResearchSourceDto[] = [];
  for (const s of x.sources.slice(0, 50)) {
    if (!s || typeof s !== 'object') continue;
    const r = s as Record<string, unknown>;
    sources.push({ title: cap(r.title, 300) || cap(r.url, 300), url: safeUrl(r.url), kind: r.kind === 'linked' ? 'linked' : 'additional',
      usedFor: cap(r.used_for, 600) });
  }
  return { text: cap(text.trim(), MAX_TEXT), sources, questions, caveats: cap(typeof x.caveats === 'string' ? x.caveats.trim() : '', 5000) };
}

const withTimeout = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
  new Promise((res) => {
    const h = setTimeout(() => res(fallback), ms);
    p.then((v) => { clearTimeout(h); res(v); }, () => { clearTimeout(h); res(fallback); });
  });

export function createResearchService(d: ResearchDeps): EngineResearchService {
  const { db, clock, artifacts, config } = d;
  const budget = createResearchBudget({ db, clock, bootId: d.bootId, capMicro: config.dailyBudgetMicro, maxRequestMicro: config.maxRequestMicro });
  const sandboxRoot = resolve(d.dataDir, 'research', 'sandbox');
  const configDir = claudeConfigDir(config.claudeConfigDir);
  const running = new Map<number, { ctl: AbortController; reason: 'cancel' | 'shutdown' | 'delete' | null; done: Promise<void> }>();
  let available: boolean | null = config.enabled ? null : false;
  let checking: Promise<boolean> | null = null;
  let stopping = false;
  const deleting = new Set<string>();                       // items whose research is being removed: no new requests

  const sandboxOf = (researchId: number) => join(sandboxRoot, `r${researchId}`);
  const onError = (e: unknown) => d.onError?.(e);

  // ── recovery: requests of an earlier process cannot continue ──
  db.tx(() => {
    const now = clock.now();
    for (const t of db.all<{ id: number; research_id: number; budget_id: number | null; spawned_at: number | null }>(
      "SELECT id, research_id, budget_id, spawned_at FROM research_turns WHERE status IN ('queued','running')")) {
      if (t.budget_id !== null) budget.settle(t.budget_id, t.spawned_at === null ? 0 : null);
      db.run("UPDATE research_turns SET status = 'interrupted', error = 'interrupted', finished_at = ? WHERE id = ?", now, t.id);
      db.run('UPDATE research SET updated_at = ? WHERE id = ?', now, t.research_id);
    }
    // A reservation without a turn (crash between the two writes) is settled at zero.
    db.run("UPDATE research_ledger SET status = 'settled', actual_micro = 0, settled_at = ? WHERE status = 'open' AND boot_id != ?",
      now, d.bootId);
  });

  function checkId(editionId: number, itemId: string): void {
    if (!Number.isInteger(editionId) || editionId <= 0 || typeof itemId !== 'string' || !ITEM_ID.test(itemId)) {
      throw new EngineError('not_found', 'item not found');
    }
  }

  // The item is readable: saved ("Uloženo na později", also after the edition expired) or the edition is visible.
  function access(editionId: number, itemId: string): { b: BuildRow; item: ViewItem; saved: boolean; viewSha: string } {
    checkId(editionId, itemId);
    const b = getBuild(db, editionId);
    if (!b || b.status !== 'published' || b.published_at === null || !b.view_sha256 || !b.input_sha256) {
      throw new EngineError('not_found', 'edition not found');
    }
    const saved = db.get<{ view_sha256: string }>('SELECT view_sha256 FROM saved_items WHERE build_id = ? AND item_id = ?', editionId, itemId);
    if (!saved && b.published_at <= clock.now() - d.editionTtlH * H) throw new EngineError('expired', 'edition expired');
    const viewSha = saved?.view_sha256 ?? b.view_sha256;
    const item = readBuildView(artifacts, { ...b, view_sha256: viewSha }).sections.flatMap((s) => s.items).find((it) => it.id === itemId);
    if (!item) throw new EngineError('not_found', 'item not found');
    return { b, item, saved: !!saved, viewSha };
  }

  const researchRow = (editionId: number, itemId: string) =>
    db.get<ResearchRow>('SELECT * FROM research WHERE build_id = ? AND item_id = ?', editionId, itemId);
  const turnsOf = (researchId: number) => db.all<TurnRow>('SELECT * FROM research_turns WHERE research_id = ? ORDER BY id', researchId);
  // The conversation: turns that a later retry superseded are left out.
  const effective = (turns: TurnRow[]) => {
    const retried = new Set(turns.map((t) => t.retry_of).filter((x): x is number => x !== null));
    return turns.filter((t) => !retried.has(t.id));
  };

  function emit(editionId: number, itemId: string, status: ResearchStatus | 'deleted'): void {
    d.events.emit({ type: 'research_changed', data: { editionId, itemId, status } });
  }

  function turnDto(t: TurnRow): ResearchTurnDto {
    const o = t.output_json ? JSON.parse(t.output_json) as StoredOutput : null;
    return { id: t.id, kind: t.kind, question: t.question, questionSource: t.question_source, status: t.status, error: t.error,
      text: o?.text ?? null, sources: o?.sources ?? [], questions: o?.questions ?? [], caveats: o?.caveats ?? '',
      createdAt: t.created_at, startedAt: t.started_at, finishedAt: t.finished_at,
      costUsd: t.cost_micro === null ? null : t.cost_micro / 1_000_000, model: t.model };
  }

  function dto(r: ResearchRow, a: { b: BuildRow; item: ViewItem; saved: boolean }): ResearchDto {
    const turns = effective(turnsOf(r.id));
    const last = turns[turns.length - 1];
    const plain = (segs: TextSeg[]) => segs.map((s) => (s.t === 'text' ? s.v : s.label)).join('');
    const no = withItemNumber(db, a.b.id, a.item).no;
    return {
      editionId: r.build_id, itemId: r.item_id, ...(no !== undefined ? { itemNo: no } : {}), title: plain(a.item.title),
      createdAt: r.created_at, status: last?.status ?? 'failed', turns: turns.map(turnDto),
      canAsk: !!r.session_id && !!last && !ACTIVE.includes(last.status) && turns.some((t) => t.kind === 'research' && t.status === 'ok'),
      saved: a.saved, budget: budget.today(),
    };
  }

  function requireAvailable(editionId: number, itemId: string): void {
    if (!config.enabled) throw new EngineError('unavailable', 'research is disabled');
    if (deleting.has(`${editionId}/${itemId}`)) throw new EngineError('busy', 'the research is being deleted');
    if (available === false) {
      void svc.checkAvailability();                         // the CLI may have become available since; next click works
      throw new EngineError('unavailable', 'research agent (claude CLI) is not available');
    }
  }

  // Refused only when today's research budget is really spent; open reservations of running requests just make it wait.
  function requireBudget(): void {
    if (budget.spentLeft() < budget.minRequest) throw new EngineError('budget_exhausted', 'daily research budget exhausted');
  }

  // New request row (queued, no reservation yet: it is taken when the request starts); the caller holds the transaction.
  function insertTurn(researchId: number, t: { kind: 'research' | 'followup'; question: string | null;
    source: 'suggested' | 'custom' | null; retryOf: number | null }): void {
    requireBudget();
    const now = clock.now();
    db.run(
      `INSERT INTO research_turns (research_id, kind, question, question_source, retry_of, status, prompt_version,
         max_budget_micro, boot_id, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?)`,
      researchId, t.kind, t.question, t.source, t.retryOf, RESEARCH_PROMPT_VERSION, d.bootId, now);
    db.run('UPDATE research SET updated_at = ? WHERE id = ?', now, researchId);
  }

  function activeTurn(researchId: number): TurnRow | undefined {
    return db.get<TurnRow>("SELECT * FROM research_turns WHERE research_id = ? AND status IN ('queued','running')", researchId);
  }

  function accounts(): string[] {
    return db.all<{ account: string }>('SELECT account FROM accounts').map((r) => r.account);
  }

  function terms(): string[] {
    const file = join(d.dataDir, 'research', 'private-terms.txt');
    const extra = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
    return privateTerms(accounts(), extra);
  }

  // ── execution ──

  function pump(): void {
    if (stopping || available !== true) return;
    while (running.size < config.concurrency) {
      const next = db.get<{ id: number }>(
        `SELECT id FROM research_turns WHERE status = 'queued' AND boot_id = ? ORDER BY id LIMIT 1`, d.bootId);
      if (!next) return;
      const now = clock.now();
      // The reservation is taken now. Blocked by running requests → wait (pump runs again when one ends); day spent → fail.
      const got = db.tx(() => {
        const r = budget.reserve();
        if (!r.ok) {
          if (budget.spentLeft() >= budget.minRequest) return 'wait' as const;
          db.run("UPDATE research_turns SET status = 'failed', error = 'budget_exhausted', finished_at = ? WHERE id = ? AND status = 'queued'", now, next.id);
          return 'refused' as const;
        }
        const n = db.run(
          "UPDATE research_turns SET status = 'running', started_at = ?, budget_id = ?, max_budget_micro = ? WHERE id = ? AND status = 'queued'",
          now, r.id, r.amount, next.id).changes;
        if (n !== 1) budget.settle(r.id, 0);
        return n === 1 ? 'run' as const : 'gone' as const;
      });
      if (got === 'wait') return;
      if (got !== 'run') {
        const row = db.get<{ build_id: number; item_id: string }>(
          'SELECT r.build_id, r.item_id FROM research_turns t JOIN research r ON r.id = t.research_id WHERE t.id = ?', next.id);
        if (got === 'refused' && row) emit(row.build_id, row.item_id, 'failed');
        continue;
      }
      const ctl = new AbortController();
      const slot: { ctl: AbortController; reason: 'cancel' | 'shutdown' | 'delete' | null; done: Promise<void> } = { ctl, reason: null, done: Promise.resolve() };
      running.set(next.id, slot);
      slot.done = execute(next.id, slot).catch(onError).finally(() => {
        running.delete(next.id);
        pump();
      });
    }
  }

  function finishTurn(t: TurnRow, status: ResearchStatus, fields: Record<string, string | number | null>, cost: number | null | 'zero'): void {
    const now = clock.now();
    db.tx(() => {
      if (t.budget_id !== null) budget.settle(t.budget_id, cost === 'zero' ? 0 : cost);
      const cols = Object.keys(fields);
      db.run(`UPDATE research_turns SET status = ?, finished_at = ?${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ?`,
        status, now, ...cols.map((c) => fields[c]), t.id);
      db.run('UPDATE research SET updated_at = ? WHERE id = ?', now, t.research_id);
    });
  }

  async function execute(turnId: number, slot: { ctl: AbortController; reason: 'cancel' | 'shutdown' | 'delete' | null }): Promise<void> {
    const t = db.get<TurnRow>('SELECT * FROM research_turns WHERE id = ?', turnId)!;
    const r = db.get<ResearchRow>('SELECT * FROM research WHERE id = ?', t.research_id)!;
    emit(r.build_id, r.item_id, 'running');
    const dir = `research/${r.id}/t${t.id}`;
    let spawned = false;
    try {
      const a = access(r.build_id, r.item_id);
      const tm = terms();
      const forbidden = [...accounts(), ...a.item.sources.map((s) => s.gmailId)];
      let prompt: string;
      let resume: string | null = null;
      if (t.kind === 'research') {
        const prepared = readPrepared(artifacts, a.b);
        const links = d.links;
        const input = await buildResearchInput({
          item: a.item, prepared, terms: tm, forbidden,
          resolveHref: async (key) => {
            if (!links) return null;
            const x = await withTimeout(links.resolve(r.build_id, `[${key}]`, r.item_id), LINK_RESOLVE_TIMEOUT_MS, null);
            return x && x.ok ? x.href : null;
          },
        });
        prompt = input.prompt;
      } else {
        resume = r.session_id;
        if (!resume) {
          finishTurn(t, 'failed', { error: 'no_session' }, 'zero');
          return;
        }
        prompt = followupPrompt(t.question ?? '', tm, forbidden);
      }
      if (slot.reason) {
        finishTurn(t, slot.reason === 'cancel' ? 'cancelled' : 'interrupted', { error: slot.reason === 'cancel' ? 'cancelled' : 'interrupted' }, 'zero');
        return;
      }
      const cwd = sandboxOf(r.id);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const args = claudeArgs({ model: config.model, maxBudgetUsd: t.max_budget_micro / 1_000_000, kind: t.kind, resume });
      // The exact input, without repeating the system prompt (versioned file, its hash) – content is already sanitized.
      const shownArgs = args.map((x, i) => (args[i - 1] === '--system-prompt' ? `<${RESEARCH_PROMPT_VERSION} sha256:${RESEARCH_PROMPT_SHA256}>` : x));
      const req = artifacts.writeJson(`${dir}/request.json`, {
        turnId: t.id, kind: t.kind, promptVersion: RESEARCH_PROMPT_VERSION, promptSha256: RESEARCH_PROMPT_SHA256, model: config.model,
        maxBudgetUsd: t.max_budget_micro / 1_000_000, resume, argv: shownArgs, cwd: `sandbox/r${r.id}`, stdin: prompt,
      });
      const stream = artifacts.openStream(`${dir}/stream.jsonl`);
      let text = '';
      let streamOk = true;
      spawned = true;
      db.run('UPDATE research_turns SET spawned_at = ?, request_path = ?, request_sha256 = ? WHERE id = ?',
        clock.now(), req.path, req.sha256, t.id);
      const outcome = await d.agent.run({
        args, cwd, stdin: prompt, signal: slot.ctl.signal, timeoutMs: config.timeoutS * 1000,
        onStdout: (c) => {
          text += c;
          if (streamOk) {
            try { stream.write(c); } catch (e) { streamOk = false; onError(e); }
          }
        },
      });
      let streamRef: ArtifactRef | null = null;
      if (streamOk) {
        try { streamRef = stream.close(); } catch (e) { onError(e); }
      }
      const parsed = parseStream(text);
      try {
        artifacts.writeJson(`${dir}/run.json`, { outcome, parsed: { ...parsed, result: parsed.result ? { ...parsed.result, output: undefined } : null } });
      } catch (e) {
        onError(e);
      }
      settleRun(t, r, outcome, parsed, slot.reason, streamRef);
    } catch (e) {
      const unclean = e instanceof UncleanInputError;
      if (!unclean) onError(e);
      const code = unclean ? 'input_unclean' : e instanceof EngineError && (e.code === 'expired' || e.code === 'not_found') ? 'item_unavailable' : 'internal';
      try {
        finishTurn(t, 'failed', { error: code }, spawned ? null : 'zero');
      } catch (e2) {
        onError(e2);
        try { db.run("UPDATE research_turns SET status = 'failed', error = 'internal', finished_at = ? WHERE id = ?", clock.now(), t.id); } catch { /* DB gone */ }
      }
    } finally {
      const after = db.get<{ status: ResearchStatus }>('SELECT status FROM research_turns WHERE id = ?', t.id);
      if (after && slot.reason !== 'delete') emit(r.build_id, r.item_id, after.status);
    }
  }

  function settleRun(t: TurnRow, r: ResearchRow, outcome: Awaited<ReturnType<ResearchAgentPort['run']>>, p: ParsedRun,
    reason: 'cancel' | 'shutdown' | 'delete' | null, streamRef: ArtifactRef | null): void {
    const res = p.result;
    // Incremental cost: this invocation only. After --resume the CLI reports the session total, so a follow-up without the
    // per-invocation figure counts the difference to the session total recorded by the previous request.
    let cost: number | null = null;
    if (res?.sinceLastCostUsd != null) cost = res.sinceLastCostUsd;
    else if (res?.totalCostUsd != null) {
      if (t.kind === 'research') cost = res.totalCostUsd;
      else {
        const prev = db.get<{ c: number | null }>(
          `SELECT session_cost_micro AS c FROM research_turns WHERE research_id = ? AND id < ? AND session_id = ? AND session_cost_micro IS NOT NULL
            ORDER BY id DESC LIMIT 1`, r.id, t.id, r.session_id)?.c;
        if (prev != null) cost = Math.max(0, res.totalCostUsd - prev / 1_000_000);
      }
    }
    const costMicro = cost === null ? null : Math.round(cost * 1_000_000);
    const output = res && !res.isError && res.subtype === 'success' ? normalizeOutput(t.kind, res.output) : null;
    let status: ResearchStatus;
    let error: string | null = null;
    if (reason === 'cancel') { status = 'cancelled'; error = 'cancelled'; }
    else if (reason) { status = 'interrupted'; error = 'interrupted'; }
    else if (outcome.timedOut) { status = 'failed'; error = 'timeout'; }
    else if (outcome.spawnError) { status = 'failed'; error = 'agent_unavailable'; }
    else if (!res) { status = 'failed'; error = `agent_exit_${outcome.exitCode ?? 'signal'}`; }
    else if (res.isError || res.subtype !== 'success') {
      status = 'failed';
      error = res.subtype && res.subtype !== 'success' ? res.subtype.slice(0, 60) : 'agent_error';
    }
    else if (!output) { status = 'failed'; error = 'invalid_output'; }
    else status = 'ok';
    const sessionId = p.sessionId;
    finishTurn(t, status, {
      error, output_json: output ? JSON.stringify(output) : null, session_id: sessionId,
      model: p.model ?? (res?.models[0] ?? null), model_version: res ? JSON.stringify(res.models) : null, cli_version: p.cliVersion,
      cost_micro: costMicro, session_cost_micro: res?.totalCostUsd != null ? Math.round(res.totalCostUsd * 1_000_000) : null,
      num_turns: res?.numTurns ?? null, tools_json: JSON.stringify(p.tools), usage_json: res?.usage ? JSON.stringify(res.usage) : null,
      duration_ms: res?.durationMs ?? null, duration_api_ms: res?.durationApiMs ?? null,
      stream_path: streamRef?.path ?? null, stream_sha256: streamRef?.sha256 ?? null,
    }, outcome.spawnError || (costMicro === null && outcome.aborted && !p.sessionId) ? 'zero' : costMicro);
    if (status === 'ok' && t.kind === 'research' && sessionId) {
      db.run('UPDATE research SET session_id = ? WHERE id = ?', sessionId, r.id);
    }
  }

  function removeFiles(researchId: number): void {
    const opts = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } as const;
    rmSync(artifacts.absPath(`research/${researchId}`), opts);
    const sandbox = sandboxOf(researchId);
    rmSync(sandbox, opts);
    // The local Claude Code session of this sandbox (the provider keeps whatever it keeps; that is not ours to delete).
    const projects = resolve(configDir, 'projects');
    const sessionDir = resolve(sessionProjectDir(configDir, sandbox));
    if (sessionDir.startsWith(projects + sep) && /r[0-9]+$/.test(sessionDir)) rmSync(sessionDir, opts);
  }

  function getDto(editionId: number, itemId: string): ResearchDto {
    const a = access(editionId, itemId);
    const r = researchRow(editionId, itemId);
    if (!r) throw new EngineError('not_found', 'no research for this item');
    return dto(r, a);
  }

  const svc: EngineResearchService = {
    budget,

    status(): ResearchStatusDto {
      const active = db.get<{ n: number }>("SELECT count(*) AS n FROM research_turns WHERE status IN ('queued','running')")!.n;
      return { enabled: config.enabled, available, active, budget: budget.today() };
    },

    list(): ResearchStateDto[] {
      const since = clock.now() - d.editionTtlH * H;
      const rows = db.all<ResearchRow & { published_at: number; saved: number }>(
        `SELECT r.*, b.published_at,
                EXISTS (SELECT 1 FROM saved_items s WHERE s.build_id = r.build_id AND s.item_id = r.item_id) AS saved
           FROM research r JOIN builds b ON b.id = r.build_id ORDER BY r.updated_at DESC, r.id DESC`);
      return rows.filter((r) => r.saved === 1 || r.published_at > since).map((r) => {
        const turns = effective(turnsOf(r.id));
        return { editionId: r.build_id, itemId: r.item_id, status: turns[turns.length - 1]?.status ?? 'failed', turns: turns.length,
          updatedAt: r.updated_at };
      });
    },

    get: getDto,

    start(editionId, itemId) {
      checkId(editionId, itemId);
      const existing = researchRow(editionId, itemId);
      if (existing) return getDto(editionId, itemId);         // reopening never starts a new research
      requireAvailable(editionId, itemId);
      access(editionId, itemId);                                // 404 / 410 before anything is written
      requireBudget();
      d.saved.save(editionId, itemId);                          // zadání §5: research saves the item
      const a = access(editionId, itemId);
      db.tx(() => {
        const now = clock.now();
        const { lastInsertRowid } = db.run(
          'INSERT INTO research (build_id, item_id, view_sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          editionId, itemId, a.viewSha, now, now);
        insertTurn(lastInsertRowid, { kind: 'research', question: null, source: null, retryOf: null });
      });
      emit(editionId, itemId, 'queued');
      pump();
      return getDto(editionId, itemId);
    },

    ask(editionId, itemId, question, source) {
      const a = access(editionId, itemId);
      const r = researchRow(editionId, itemId);
      if (!r) throw new EngineError('not_found', 'no research for this item');
      if (typeof question !== 'string' || !question.trim() || question.length > MAX_QUESTION) throw new EngineError('bad_request', 'invalid question');
      if (source !== 'suggested' && source !== 'custom') throw new EngineError('bad_request', 'invalid source');
      requireAvailable(editionId, itemId);
      if (activeTurn(r.id)) throw new EngineError('busy', 'a request of this research is running');
      if (!dto(r, a).canAsk) throw new EngineError('conflict', 'the research has no finished result to continue');
      const q = scrubText(question.trim(), terms());
      db.tx(() => insertTurn(r.id, { kind: 'followup', question: q, source, retryOf: null }));
      emit(editionId, itemId, 'queued');
      pump();
      return getDto(editionId, itemId);
    },

    cancel(editionId, itemId) {
      access(editionId, itemId);
      const r = researchRow(editionId, itemId);
      if (!r) throw new EngineError('not_found', 'no research for this item');
      const t = activeTurn(r.id);
      if (t) {
        const slot = running.get(t.id);
        if (slot) {
          slot.reason = 'cancel';
          slot.ctl.abort();
        } else if (t.status === 'queued') {
          finishTurn(t, 'cancelled', { error: 'cancelled' }, 'zero');
          emit(editionId, itemId, 'cancelled');
        }
      }
      return getDto(editionId, itemId);
    },

    retry(editionId, itemId) {
      access(editionId, itemId);
      const r = researchRow(editionId, itemId);
      if (!r) throw new EngineError('not_found', 'no research for this item');
      requireAvailable(editionId, itemId);
      const turns = effective(turnsOf(r.id));
      const last = turns[turns.length - 1];
      if (!last || !RETRYABLE.includes(last.status)) throw new EngineError('conflict', 'nothing to retry');
      db.tx(() => insertTurn(r.id, { kind: last.kind, question: last.question, source: last.question_source, retryOf: last.id }));
      emit(editionId, itemId, 'queued');
      pump();
      return getDto(editionId, itemId);
    },

    async remove(editionId, itemId) {
      checkId(editionId, itemId);
      const r = researchRow(editionId, itemId);
      if (!r) return { removed: false };
      const key = `${editionId}/${itemId}`;
      if (deleting.has(key)) return { removed: false };
      deleting.add(key);
      try {
        await removeResearch(r);
      } finally {
        deleting.delete(key);
      }
      emit(editionId, itemId, 'deleted');
      return { removed: true };
    },

    async checkAvailability() {
      if (!config.enabled) {
        available = false;
        return false;
      }
      if (checking) return checking;
      checking = (async () => {
        const v = await d.agent.version().catch(() => null);
        available = v !== null;
        if (!available) {
          // Requests accepted while the check was running cannot run.
          for (const t of db.all<TurnRow>("SELECT * FROM research_turns WHERE status = 'queued'")) {
            finishTurn(t, 'failed', { error: 'agent_unavailable' }, 'zero');
            const r = db.get<ResearchRow>('SELECT * FROM research WHERE id = ?', t.research_id);
            if (r) emit(r.build_id, r.item_id, 'failed');
          }
        }
        pump();
        return available;
      })().finally(() => { checking = null; });
      return checking;
    },

    sweep() {
      // A kept research of an item that is neither saved nor within its edition's window can no longer be opened (zadání
      // §5: it lives as long as the item); its data is removed like an explicit deletion.
      const since = clock.now() - d.editionTtlH * H;
      const gone = db.all<ResearchRow>(
        `SELECT r.* FROM research r JOIN builds b ON b.id = r.build_id
          WHERE b.published_at <= ? AND NOT EXISTS (SELECT 1 FROM saved_items s WHERE s.build_id = r.build_id AND s.item_id = r.item_id)
            AND NOT EXISTS (SELECT 1 FROM research_turns t WHERE t.research_id = r.id AND t.status IN ('queued','running'))`, since);
      let n = 0;
      for (const r of gone) {
        const key = `${r.build_id}/${r.item_id}`;
        if (deleting.has(key)) continue;
        db.tx(() => {
          db.run('DELETE FROM research_turns WHERE research_id = ?', r.id);
          db.run('DELETE FROM research WHERE id = ?', r.id);
        });
        try { removeFiles(r.id); } catch (e) { onError(e); }
        n++;
      }
      return n;
    },

    async whenIdle() {
      while (running.size > 0) await Promise.allSettled([...running.values()].map((s) => s.done));
    },

    async stop() {
      stopping = true;
      for (const s of running.values()) {
        s.reason = 'shutdown';
        s.ctl.abort();
      }
      await svc.whenIdle();
    },

    diag(limit = 50) {
      return diagRows(limit);
    },
  };

  // A running request is stopped first, so nothing writes into the research after it is gone.
  async function removeResearch(r: ResearchRow): Promise<void> {
      const pendings: Promise<void>[] = [];
      for (const t of turnsOf(r.id)) {
        const slot = running.get(t.id);
        if (slot) {
          slot.reason = 'delete';
          slot.ctl.abort();
          pendings.push(slot.done);
        }
      }
      await Promise.allSettled(pendings);
      db.tx(() => {
        const open = db.all<{ budget_id: number }>(
          "SELECT budget_id FROM research_turns WHERE research_id = ? AND status IN ('queued','running') AND budget_id IS NOT NULL", r.id);
        for (const o of open) budget.settle(o.budget_id, 0);
        db.run('DELETE FROM research_turns WHERE research_id = ?', r.id);
        db.run('DELETE FROM research WHERE id = ?', r.id);
      });
      try {
        removeFiles(r.id);
      } catch (e) {
        onError(e);
      }
  }

  function diagRows(limit: number): unknown[] {
      return db.all(
        `SELECT t.id, t.research_id AS researchId, r.build_id AS editionId, r.item_id AS itemId, t.kind, t.question_source AS questionSource,
                t.status, t.error, t.prompt_version AS promptVersion, t.model, t.model_version AS modelVersion, t.cli_version AS cliVersion,
                t.max_budget_micro / 1e6 AS maxBudgetUsd, t.cost_micro / 1e6 AS costUsd, t.session_cost_micro / 1e6 AS sessionCostUsd,
                t.num_turns AS numTurns, t.tools_json AS tools, t.duration_ms AS durationMs, t.duration_api_ms AS durationApiMs,
                t.started_at AS startedAt, t.finished_at AS finishedAt,
                CASE WHEN t.finished_at IS NOT NULL AND t.started_at IS NOT NULL THEN t.finished_at - t.started_at END AS wallMs,
                t.request_path AS requestPath, t.stream_path AS streamPath
           FROM research_turns t JOIN research r ON r.id = t.research_id ORDER BY t.id DESC LIMIT ?`, Math.min(Math.max(1, limit), 500))
        .map((x) => {
          const row = x as Record<string, unknown>;
          return { ...row, tools: typeof row.tools === 'string' ? JSON.parse(row.tools) : null };
        });
  }
  return svc;
}
