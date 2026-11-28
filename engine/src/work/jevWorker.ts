import { canonicalJson, sha256 } from '../artifacts.ts';
import { JEV_ENDPOINT, JEV_INPUT_VERSION, JEV_PROVIDER, jevRequest } from '../models/jev.ts';
import { jevInputSafe } from '../text/prepare.ts';
import type { Clock, Db, EventBus, JevRequest, ModelRunner, TextPipeline } from '../types.ts';
import { createLoop, withFocus, type FocusWorker, type Task } from './loop.ts';
import { bootstrapResolved, MESSAGE_COLUMNS, toRaw, type MessageRow } from './shared.ts';

// Jev L0 classification in the background (architecture §8.2): pending messages with content 'ok',
// no ok result yet and fewer than 2 attempts, newest first; concurrency 2, timeout 60 s. Before the
// bootstrap is resolved only messages from the last AUTH_WINDOW_H (authentication mail) are classified.
// Results go to jev_results (append-only) and never to the editor. A failure leaves the message whole for
// the editor. Budget or policy denial records no attempt; the message stays queued for a later pass.

export const JEV_MAX_ATTEMPTS = 2;
export const JEV_CONCURRENCY = 2;
export const JEV_TIMEOUT_MS = 60_000;
export const AUTH_TYPE = 'Autentizace';
// Technical reason recorded when the Jev input fails the final leak check (review C1); Jev is not called.
export const JEV_UNSAFE_INPUT = 'unsafe_input';

export interface JevWorkerOptions {
  db: Db;
  clock: Clock;
  runner: ModelRunner;
  pipeline: Pick<TextPipeline, 'jevText'>;
  events: EventBus;
  enabled: boolean;                  // JEV_ENABLED
  authWindowH: number;               // AUTH_WINDOW_H
  intervalMs?: number;
  timeoutMs?: number;
  batch?: number;
  bootId?: string;                   // boot_id of the call row recorded for an unsafe input (review C1)
  onClassified?(seq: number, messageType: string | null): void;  // e.g. kick the segmentation worker
  onError?(e: unknown): void;
}

const choice = (answers: Record<string, unknown>, key: string): string | null => {
  const c = (answers[key] as { choice?: unknown } | undefined)?.choice;
  return typeof c === 'string' ? c : null;
};

export function createJevWorker(o: JevWorkerOptions): FocusWorker {
  const { db, clock } = o;
  // Focused messages (a build waiting for its snapshot, a diagnostic rebuild) go first and are picked even when they are no
  // longer pending (a rebuild over an already published snapshot).
  const focused = new Map<number, number>();

  function pick(exclude: ReadonlySet<string>, limit: number): Task[] {
    if (!o.enabled) return [];
    const focus = JSON.stringify([...focused.keys()]);
    const resolved = bootstrapResolved(db) ? 1 : 0;
    const since = clock.now() - o.authWindowH * 3_600_000;
    const rows = db.all<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS}
         FROM messages m JOIN message_content c ON c.seq = m.seq
        WHERE (m.state = 'pending' OR m.seq IN (SELECT value FROM json_each(?))) AND c.status = 'ok'
          AND NOT EXISTS (SELECT 1 FROM jev_results j WHERE j.message_seq = m.seq AND j.status = 'ok')
          AND (SELECT count(*) FROM jev_results j WHERE j.message_seq = m.seq) < ?
          AND NOT EXISTS (SELECT 1 FROM jev_results j JOIN model_calls c ON c.id = j.call_id
                           WHERE j.message_seq = m.seq AND c.error = '${JEV_UNSAFE_INPUT}')
          AND (? = 1 OR m.internal_date >= ?)
        ORDER BY m.seq IN (SELECT value FROM json_each(?)) DESC, m.internal_date DESC, m.seq DESC
        LIMIT ?`,
      focus, JEV_MAX_ATTEMPTS, resolved, since, focus, limit + exclude.size,
    );
    return rows.filter((r) => !exclude.has(String(r.seq))).slice(0, limit).map((r) => ({
      key: String(r.seq),
      run: (signal) => classify(r, signal),
    }));
  }

  // Unsafe input (review C1): no Jev call, no request artifact, no reservation. A terminal 'policy_denied' call row with
  // the technical reason only + an 'error' result, so the message is not picked again and goes to the editor whole
  // (where the editor's own leak check applies).
  function recordUnsafe(seq: number, req: JevRequest): void {
    const now = clock.now();
    db.tx(() => {
      const callId = db.run(
        `INSERT INTO model_calls (kind, message_seq, provider, model, endpoint, config_sha256, status, error, boot_id, started_at,
           finished_at) VALUES ('jev', ?, ?, ?, ?, ?, 'policy_denied', ?, ?, ?, ?)`,
        seq, JEV_PROVIDER, req.model, JEV_ENDPOINT, sha256(canonicalJson({ model: req.model, questions: req.questions })),
        JEV_UNSAFE_INPUT, o.bootId ?? 'jev-worker', now, now,
      ).lastInsertRowid;
      db.run(
        `INSERT INTO jev_results (message_seq, call_id, status, jev_input_version, created_at) VALUES (?, ?, 'error', ?, ?)`,
        seq, callId, JEV_INPUT_VERSION, now,
      );
    });
  }

  async function classify(row: MessageRow, signal: AbortSignal): Promise<'next' | 'pause'> {
    const raw = toRaw(row);
    const req = jevRequest(o.pipeline, raw);
    if (!jevInputSafe(req.state)) {
      recordUnsafe(raw.seq, req);
      return 'next';
    }
    const out = await o.runner.runJev(req, { messageSeq: raw.seq, signal });
    if (out.status === 'budget_denied' || out.status === 'policy_denied') return 'pause';
    if (out.status === 'aborted') return 'pause';             // worker stopping; not an attempt
    const now = clock.now();
    if (out.status === 'ok' && out.answers) {
      const type = choice(out.answers, 'message_type');
      db.run(
        `INSERT INTO jev_results (message_seq, call_id, status, jev_input_version, message_type, multiple_topics, answers_json,
           created_at) VALUES (?, ?, 'ok', ?, ?, ?, ?, ?)`,
        raw.seq, out.callId, JEV_INPUT_VERSION, type, choice(out.answers, 'multiple_topics'), canonicalJson(out.answers), now,
      );
      if (type === AUTH_TYPE) {
        o.events.emit({ type: 'auth_message', data: { account: raw.account, gmailId: raw.gmailId, receivedAt: raw.internalDate } });
      }
      o.onClassified?.(raw.seq, type);
    } else {
      db.run(
        `INSERT INTO jev_results (message_seq, call_id, status, jev_input_version, created_at) VALUES (?, ?, 'error', ?, ?)`,
        raw.seq, out.callId, JEV_INPUT_VERSION, now,
      );
    }
    return 'next';
  }

  return withFocus(focused, createLoop({
    clock, pick, onError: o.onError,
    intervalMs: o.intervalMs ?? 300_000,
    timeoutMs: o.timeoutMs ?? JEV_TIMEOUT_MS,
    concurrency: JEV_CONCURRENCY,
    batch: o.batch ?? 20,
  }));
}
