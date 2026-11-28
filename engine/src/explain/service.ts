import { EngineError } from '../errors.ts';
import type { FrozenOrModel } from '../config.ts';
import { viewTerms } from '../edition/assemble.ts';
import { getBuild, type BuildRow, type PreparedArtifact } from '../edition/freeze.ts';
import type { ReadableArtifacts } from '../edition/publish.ts';
import { readBuildView, readPrepared } from '../edition/queries.ts';
import { ITEM_ID } from '../edition/saved.ts';
import type {
  Clock, Db, ExplanationDto, ExplanationKind, ExplanationService, ExplanationStatus, ModelRunner, TextPipeline, ViewItem,
} from '../types.ts';
import { EXPLAIN_PROMPT_VERSION, explainBody, explainUser, MAX_QUESTION, prepareQuestion, subjectKey } from './input.ts';

// V0.2 "Vysvětli" (zadání .devdoc/ReMail_V0.2_Vysvetli_zadani.md): an explanation of a term the editor proposed for an
// item, or an answer to the reader's own question about the item, from the editor's model and its own knowledge only
// (no web search, no agent, no tools). Every call goes through the engine's model runner: routing policy, ZDR, the shared
// daily budget (budget_ledger, kind 'explain'), artifacts of the exact request.
//
// - Only on an explicit request: list() reads, explain() is the reader's click. Nothing else calls a model here.
// - Stored per item and normalized subject (UNIQUE): a stored answer is returned again without a call; a request for a
//   subject whose call is still running joins it; a failed one is generated again on the next request.
// - A term must be one of the item's terms (assembler v3); a question is free text through TextPipeline (prepareQuestion).
// - Readable while its item is: saved ("Uloženo na později", also after the edition expired) or the edition within
//   EDITION_TTL_H. sweep() removes explanations of items that can no longer be opened (zadání §5: same lifetime).
// - Never saves the item, never touches the research ("Zjisti víc"), messages, builds or feedback.
// - Restart: rows left 'running' by an earlier process are marked failed ('interrupted') and may be requested again.

const H = 3_600_000;
export const EXPLAIN_TIMEOUT_S = 90;
export const EXPLAIN_CONCURRENCY = 3;
const MAX_ANSWER = 4_000;

export interface ExplainDeps {
  db: Db;
  clock: Clock;
  bootId: string;
  artifacts: ReadableArtifacts;
  runner: Pick<ModelRunner, 'runOpenRouter'>;
  pipeline: Pick<TextPipeline, 'prepare'>;
  model: FrozenOrModel;                     // config.models.explainer
  editionTtlH: number;
  timeoutS?: number;
  concurrency?: number;
  onError?(e: unknown): void;
}

export interface EngineExplanationService extends ExplanationService {
  sweep(): number;
  whenIdle(): Promise<void>;
  stop(): Promise<void>;
}

interface Row { id: number; build_id: number; item_id: string; kind: ExplanationKind; subject: string; subject_key: string;
  status: ExplanationStatus; error: string | null; answer: string | null; needs_current_info: number; created_at: number;
  finished_at: number | null }

const dto = (r: Row): ExplanationDto => ({
  id: r.id, editionId: r.build_id, itemId: r.item_id, kind: r.kind, subject: r.subject, status: r.status, error: r.error,
  answer: r.answer, needsCurrentInfo: r.needs_current_info === 1, basis: 'model_knowledge', createdAt: r.created_at,
  finishedAt: r.finished_at,
});

// Technical error code of a model call that produced no answer (never model or mail text).
function errorOf(status: string): string {
  switch (status) {
    case 'budget_denied': return 'budget_exhausted';
    case 'policy_denied': return 'policy_denied';
    case 'timeout': return 'timeout';
    case 'aborted': return 'aborted';
    case 'truncated': case 'invalid_json': return 'invalid_output';
    default: return 'model_error';
  }
}

// Structured output → answer. null = it does not match the schema.
export function normalizeAnswer(o: unknown): { answer: string; needsCurrentInfo: boolean } | null {
  if (!o || typeof o !== 'object') return null;
  const x = o as Record<string, unknown>;
  if (typeof x.answer !== 'string' || !x.answer.trim() || typeof x.needs_current_info !== 'boolean') return null;
  return { answer: x.answer.trim().slice(0, MAX_ANSWER), needsCurrentInfo: x.needs_current_info };
}

export function createExplanationService(d: ExplainDeps): EngineExplanationService {
  const { db, clock, artifacts } = d;
  const timeoutMs = (d.timeoutS ?? EXPLAIN_TIMEOUT_S) * 1000;
  const concurrency = d.concurrency ?? EXPLAIN_CONCURRENCY;
  const inflight = new Map<string, { ctl: AbortController; done: Promise<ExplanationDto> }>();
  let stopping = false;

  db.run("UPDATE explanations SET status = 'failed', error = 'interrupted', finished_at = ?, updated_at = ? WHERE status = 'running' AND boot_id != ?",
    clock.now(), clock.now(), d.bootId);

  function access(editionId: number, itemId: string): { b: BuildRow; item: ViewItem } {
    if (!Number.isInteger(editionId) || editionId <= 0 || typeof itemId !== 'string' || !ITEM_ID.test(itemId)) {
      throw new EngineError('not_found', 'item not found');
    }
    const b = getBuild(db, editionId);
    if (!b || b.status !== 'published' || b.published_at === null || !b.view_sha256 || !b.input_sha256) {
      throw new EngineError('not_found', 'edition not found');
    }
    const saved = db.get<{ view_sha256: string }>('SELECT view_sha256 FROM saved_items WHERE build_id = ? AND item_id = ?', editionId, itemId);
    if (!saved && b.published_at <= clock.now() - d.editionTtlH * H) throw new EngineError('expired', 'edition expired');
    const view = readBuildView(artifacts, { ...b, view_sha256: saved?.view_sha256 ?? b.view_sha256 });
    const item = view.sections.flatMap((s) => s.items).find((it) => it.id === itemId);
    if (!item) throw new EngineError('not_found', 'item not found');
    return { b, item };
  }

  const rowOf = (editionId: number, itemId: string, kind: ExplanationKind, key: string) =>
    db.get<Row>('SELECT * FROM explanations WHERE build_id = ? AND item_id = ? AND kind = ? AND subject_key = ?', editionId, itemId, kind, key);
  const byId = (id: number) => db.get<Row>('SELECT * FROM explanations WHERE id = ?', id)!;

  // The subject as it is stored and sent: a term exactly as the item lists it, a question after TextPipeline.
  function subjectOf(item: ViewItem, kind: ExplanationKind, raw: unknown): string {
    if (kind !== 'term' && kind !== 'question') throw new EngineError('bad_request', 'invalid kind');
    if (typeof raw !== 'string' || !raw.trim()) throw new EngineError('bad_request', 'empty subject');
    if (kind === 'term') {
      const key = subjectKey(raw);
      const term = viewTerms(item.terms).find((t) => subjectKey(t) === key);
      if (!term) throw new EngineError('bad_request', 'not a term of the item');
      return term;
    }
    if (raw.length > MAX_QUESTION) throw new EngineError('bad_request', 'question too long');
    const q = prepareQuestion(d.pipeline, raw);
    if (!q) throw new EngineError('bad_request', 'question cannot be passed on safely');
    return q;
  }

  async function generate(id: number, a: { b: BuildRow; item: ViewItem }, ctl: AbortController): Promise<ExplanationDto> {
    const r = byId(id);
    const finish = (status: ExplanationStatus, f: { error?: string | null; answer?: string | null; needs?: boolean; callId?: number | null }) => {
      const now = clock.now();
      db.run(`UPDATE explanations SET status = ?, error = ?, answer = ?, needs_current_info = ?, call_id = coalesce(?, call_id),
                finished_at = ?, updated_at = ? WHERE id = ?`,
        status, f.error ?? null, f.answer ?? null, f.needs ? 1 : 0, f.callId ?? null, now, now, id);
      return dto(byId(id));
    };
    try {
      let prepared: PreparedArtifact | null = null;
      try {
        prepared = readPrepared(artifacts, a.b);
      } catch {
        prepared = null;                       // artifact gone (retention): the item text alone
      }
      const { user } = explainUser({ item: a.item, prepared, kind: r.kind, subject: r.subject });
      const body = explainBody(user, d.model);
      const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(timeoutMs)]);
      const out = await d.runner.runOpenRouter('explain', body, { signal, artifactDir: `explain/${id}/calls/{call}` });
      if (out.status !== 'ok') return finish('failed', { error: errorOf(out.status), callId: out.callId });
      const ans = normalizeAnswer(out.output);
      if (!ans) return finish('failed', { error: 'invalid_output', callId: out.callId });
      return finish('ok', { answer: ans.answer, needs: ans.needsCurrentInfo, callId: out.callId });
    } catch (e) {
      d.onError?.(e);
      return finish('failed', { error: 'internal' });
    }
  }

  return {
    list(editionId, itemId) {
      access(editionId, itemId);
      return db.all<Row>('SELECT * FROM explanations WHERE build_id = ? AND item_id = ? ORDER BY id', editionId, itemId).map(dto);
    },

    explain(editionId, itemId, kind, subject) {
      const a = access(editionId, itemId);
      const s = subjectOf(a.item, kind, subject);
      const key = subjectKey(s);
      const flightKey = `${editionId}/${itemId}/${kind}/${key}`;
      const flying = inflight.get(flightKey);
      if (flying) return flying.done;
      const existing = rowOf(editionId, itemId, kind, key);
      if (existing?.status === 'ok') return Promise.resolve(dto(existing));
      if (stopping) throw new EngineError('unavailable', 'shutting down');
      if (inflight.size >= concurrency) throw new EngineError('busy', 'too many explanations running');
      const now = clock.now();
      const id = db.tx(() => {
        if (existing) {
          db.run(`UPDATE explanations SET status = 'running', error = NULL, answer = NULL, needs_current_info = 0, subject = ?,
                    prompt_version = ?, boot_id = ?, updated_at = ?, finished_at = NULL WHERE id = ?`,
            s, EXPLAIN_PROMPT_VERSION, d.bootId, now, existing.id);
          return existing.id;
        }
        return db.run(`INSERT INTO explanations (build_id, item_id, kind, subject, subject_key, status, prompt_version, boot_id,
                         created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
          editionId, itemId, kind, s, key, EXPLAIN_PROMPT_VERSION, d.bootId, now, now).lastInsertRowid;
      });
      const ctl = new AbortController();
      const done = generate(id, a, ctl).finally(() => inflight.delete(flightKey));
      inflight.set(flightKey, { ctl, done });
      return done;
    },

    sweep() {
      // Explanations of items that are neither saved nor within their edition's window can no longer be opened.
      const since = clock.now() - d.editionTtlH * H;
      return db.run(
        `DELETE FROM explanations WHERE status != 'running'
           AND build_id IN (SELECT id FROM builds WHERE published_at <= ?)
           AND NOT EXISTS (SELECT 1 FROM saved_items s WHERE s.build_id = explanations.build_id AND s.item_id = explanations.item_id)`,
        since).changes;
    },

    async whenIdle() {
      while (inflight.size > 0) await Promise.allSettled([...inflight.values()].map((f) => f.done));
    },

    async stop() {
      stopping = true;
      for (const f of inflight.values()) f.ctl.abort();
      while (inflight.size > 0) await Promise.allSettled([...inflight.values()].map((f) => f.done));
    },
  };
}
