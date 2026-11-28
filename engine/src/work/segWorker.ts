import { canonicalJson } from '../artifacts.ts';
import { expectedProvider } from '../models/policy.ts';
import { CALL_DIR_TOKEN } from '../models/runner.ts';
import type { FrozenOrModel } from '../config.ts';
import type { CallStatus, Clock, Db, ModelRunner, OrRequestBody, PreparedMessage, SegmenterInput, TextPipeline } from '../types.ts';
import { createLoop, withFocus, type FocusWorker, type Task } from './loop.ts';
import { bootstrapResolved, MESSAGE_COLUMNS, toRaw, type MessageRow } from './shared.ts';

// T22/C segmentation in the background (architecture §8.2, spec §4.2). Candidate: pending message with
// content 'ok' whose latest ok Jev result is Newsletter ∧ multiple_topics = Ano; only after the bootstrap
// is resolved. Cache key = (input_sha256, config_sha256) from TextPipeline.segmenterInput: an identical
// normalized input with an identical configuration is never sent twice. 'ok' only after strict
// validation (TextPipeline.checkCuts); otherwise the outcome is recorded as 'invalid' or 'error' (the
// fallback: the editor gets the whole body) and not retried. A budget/policy denial records nothing and
// the message stays queued. Concurrency 1, timeout SEG_TIMEOUT_S.

export const SEG_CONCURRENCY = 1;

export interface SegWorkerOptions {
  db: Db;
  clock: Clock;
  runner: ModelRunner;
  pipeline: Pick<TextPipeline, 'prepare' | 'segmenterInput' | 'checkCuts' | 'isAuthSubject'>;
  model: FrozenOrModel;              // config.models.segmenter
  schema: unknown;                   // frozen/segment-C.schema.json (its SHA is part of config_sha256)
  timeoutMs: number;                 // SEG_TIMEOUT_S × 1000
  intervalMs?: number;
  batch?: number;
  onError?(e: unknown): void;
}

export function segmenterBody(si: SegmenterInput, m: FrozenOrModel, schema: unknown): OrRequestBody {
  return {
    model: m.model,
    max_tokens: m.maxTokens,
    stream: true,
    reasoning: { effort: m.reasoningEffort },
    provider: expectedProvider(m),
    response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema } },
    usage: { include: true },
    messages: [{ role: 'system', content: si.system }, { role: 'user', content: si.user }],
  };
}

// Model-call outcome → cached segmentation status. invalid_json/truncated are invalid output; transport,
// HTTP, timeout and late are errors. null = not recorded (stays queued).
export function segStatusOf(s: CallStatus): 'invalid' | 'error' | null {
  if (s === 'budget_denied' || s === 'policy_denied' || s === 'aborted' || s === 'interrupted' || s === 'started') return null;
  if (s === 'invalid_json' || s === 'truncated') return 'invalid';
  return 'error';
}

const integerCuts = (output: unknown): unknown => {
  const c = (output as { cuts?: unknown } | null)?.cuts;
  return Array.isArray(c) && c.length <= 1000 && c.every((x) => Number.isSafeInteger(x)) ? c : undefined;
};

export function createSegWorker(o: SegWorkerOptions): FocusWorker {
  const { db, clock } = o;
  const focused = new Map<number, number>();         // see the Jev worker: focused first, also when no longer pending

  const cached = (si: SegmenterInput) => db.get<{ status: string }>(
    'SELECT status FROM segmentations WHERE input_sha256 = ? AND config_sha256 = ?', si.inputSha256, si.configSha256,
  ) !== undefined;

  function pick(exclude: ReadonlySet<string>, limit: number): Task[] {
    if (!bootstrapResolved(db)) return [];
    const focus = JSON.stringify([...focused.keys()]);
    const rows = db.all<MessageRow & { jev_type: string | null }>(
      `SELECT ${MESSAGE_COLUMNS}
         FROM messages m JOIN message_content c ON c.seq = m.seq
         JOIN jev_results j ON j.id = (SELECT max(id) FROM jev_results WHERE message_seq = m.seq AND status = 'ok')
        WHERE (m.state = 'pending' OR m.seq IN (SELECT value FROM json_each(?)))
          AND c.status = 'ok' AND j.message_type = 'Newsletter' AND j.multiple_topics = 'Ano'
        ORDER BY m.seq IN (SELECT value FROM json_each(?)) DESC, m.internal_date DESC, m.seq DESC`,
      focus, focus,
    );
    const tasks: Task[] = [];
    for (const r of rows) {
      if (tasks.length >= limit) break;
      if (exclude.has(String(r.seq))) continue;
      const raw = toRaw(r);
      const prepared = o.pipeline.prepare(raw, { isAuth: o.pipeline.isAuthSubject(raw.subject) });
      if (prepared.leak !== 'ok') continue;              // editor gets the header only (fallback 'leak')
      let si: SegmenterInput;
      try {
        si = o.pipeline.segmenterInput(prepared);
      } catch {
        continue;                                        // not segmentable (e.g. "Links:" mid-body): editor gets it whole
      }
      if (cached(si)) continue;                          // cache hit: no call
      tasks.push({ key: String(r.seq), run: (signal) => segment(raw.seq, prepared, si, signal) });
    }
    return tasks;
  }

  function record(si: SegmenterInput, status: 'ok' | 'invalid' | 'error', callId: number,
    cuts: unknown, errors: string[] | null): void {
    db.run(
      `INSERT OR IGNORE INTO segmentations (input_sha256, config_sha256, status, blocks, cuts_json, errors_json, call_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      si.inputSha256, si.configSha256, status, si.blocks, cuts === undefined ? null : canonicalJson(cuts),
      errors ? JSON.stringify(errors) : null, callId, clock.now(),
    );
  }

  async function segment(seq: number, p: PreparedMessage, si: SegmenterInput, signal: AbortSignal): Promise<'next' | 'pause'> {
    if (cached(si)) return 'next';
    const out = await o.runner.runOpenRouter('segmenter', segmenterBody(si, o.model, o.schema), {
      messageSeq: seq, signal, artifactDir: `calls/${CALL_DIR_TOKEN}`,
    });
    if (out.status === 'ok') {
      const check = o.pipeline.checkCuts(p, out.output);
      if (check.ok) record(si, 'ok', out.callId, (out.output as { cuts: unknown }).cuts, null);
      // Review C5: an invalid output may echo mail text; only its cuts are kept, and only when they are integers.
      else record(si, 'invalid', out.callId, integerCuts(out.output), check.errors);
      return 'next';
    }
    // A served model/provider/tier mismatch was sent and billed: record it instead of retrying.
    const s = out.status === 'policy_denied' && out.result ? 'error' : segStatusOf(out.status);
    if (s === null) return 'pause';
    // Technical status and HTTP status only, never the provider's error text (review C5).
    const http = out.result?.httpStatus;
    record(si, s, out.callId, undefined, [out.status, ...(typeof http === 'number' ? [`http_${http}`] : [])]);
    return 'next';
  }

  return withFocus(focused, createLoop({
    clock, pick, onError: o.onError,
    intervalMs: o.intervalMs ?? 300_000,
    timeoutMs: o.timeoutMs,
    concurrency: SEG_CONCURRENCY,
    batch: o.batch ?? 10,
  }));
}
