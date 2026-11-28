import { canonicalJson, sha256 } from '../artifacts.ts';
import type { EngineConfig } from '../config.ts';
import type {
  ArtifactRef, ArtifactStore, Budget, CallCtx, CallKind, CallStatus, Clock, Db, JevPort, JevRequest, Micro, ModelRunner,
  OpenRouterPort, OrRequestBody, OrResult, RunOutcome,
} from '../types.ts';
import { ownsDb } from '../instance.ts';
import { JEV_ENDPOINT, JEV_PROVIDER, JevError } from './jev.ts';
import { expectedProvider, type Policy } from './policy.ts';
import { jevActualMicro, jevEstimateMicro, jevTokens, orActualMicro, orEstimateMicro } from './pricing.ts';

// Every paid model call goes through here (architecture §9, §14 Instrumentation):
//   model_calls 'started' → policy (picks the approved endpoint) → request.json (the body actually sent: pinned to that
//   endpoint) → atomic budget reservation (conservative upper bound, at the endpoint's frozen price)
//   → call (raw stream to an artifact) → settlement by actual usage (unknown → reservation stays counted)
//   → terminal status, in one transaction with the settlement.
// Failures are recorded too, with or without output. A result that arrives after the caller's
// signal fired, or when isCurrent() is false, is stored and settled but returned as 'late' with no output.
// Nothing is reserved or sent when the caller is no longer current (ctx.isCurrent(), e.g. a build past its deadline)
// or this process no longer owns the database (takeover, meta.instance): checked right before the reservation and
// right before sending, after every await.
//
// Artifacts: ctx.artifactDir is the exact directory of the call; the segment "{call}" is replaced by the
// model_calls id (workers use "calls/{call}"). Files: request.json, raw.sse | raw.json, output.json.

export const CALL_DIR_TOKEN = '{call}';
const OK_STOP = new Set(['stop', 'end_turn']);

export interface RunnerOptions {
  db: Db;
  clock: Clock;
  bootId: string;
  budget: Budget;
  artifacts: ArtifactStore;
  openRouter: OpenRouterPort;
  policy: Policy;
  jev: JevPort | null;                   // null → Jev disabled; runJev answers 'policy_denied'
  config: Pick<EngineConfig, 'models' | 'jevReserveUsdPerMTok' | 'jevPriceUsdPerMTok'>;
}

interface Finish {
  status: CallStatus;
  error?: string | null;
  httpStatus?: number | null;
  result?: OrResult | null;
  rawRef?: ArtifactRef | null;
  outputRef?: ArtifactRef | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  settle?: { actual: Micro | null; source: 'billed' | 'computed' | 'zero' | null };
}

const isTimeout = (s: AbortSignal) => (s.reason as { name?: string } | undefined)?.name === 'TimeoutError';
const abortStatus = (s: AbortSignal): CallStatus => (isTimeout(s) ? 'timeout' : 'aborted');

export function orConfigSha(body: OrRequestBody): string {
  const { messages, ...params } = body;
  const system = messages.filter((m) => m.role === 'system').map((m) => sha256(m.content));
  return sha256(canonicalJson({ ...params, systemSha256: system }));
}

export function createRunner(o: RunnerOptions): ModelRunner {
  const { db, clock, artifacts } = o;

  function start(kind: CallKind, provider: string, model: string, endpoint: string, configSha: string,
    ctx: { buildId?: number; rerunId?: number; messageSeq?: number }): number {
    return db.run(
      `INSERT INTO model_calls (kind, build_id, rerun_id, message_seq, provider, model, endpoint, config_sha256, status,
         boot_id, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'started', ?, ?)`,
      kind, ctx.buildId ?? null, ctx.rerunId ?? null, ctx.messageSeq ?? null, provider, model, endpoint, configSha,
      o.bootId, clock.now(),
    ).lastInsertRowid;
  }

  function writeRequest(callId: number, dir: string, body: unknown): void {
    const ref = artifacts.writeJson(`${dir}/request.json`, body);
    db.run('UPDATE model_calls SET request_path = ?, request_sha256 = ? WHERE id = ?', ref.path, ref.sha256, callId);
  }

  // Atomic: reservation row and its link to the call, or neither.
  function reserve(callId: number, kind: CallKind, est: Micro): { ok: true; id: number } | { ok: false; why: string } {
    return db.tx(() => {
      const r = o.budget.reserve(kind, est);
      if (!r.ok) return { ok: false as const, why: `budget: committed ${r.committed} + estimate ${est} > cap ${r.cap} µUSD` };
      db.run('UPDATE model_calls SET budget_id = ? WHERE id = ?', r.id, callId);
      return { ok: true as const, id: r.id };
    });
  }

  // Terminal state + settlement in one transaction; runs at most once per call.
  function finish(callId: number, budgetId: number | null, f: Finish): void {
    const r = f.result ?? null;
    const u = r?.usage ?? null;
    db.tx(() => {
      if (budgetId !== null && f.settle) o.budget.settle(budgetId, f.settle.actual, f.settle.source);
      db.run(
        `UPDATE model_calls SET status = ?, error = ?, http_status = ?, stop_reason = ?, served_model = ?, served_provider = ?,
           service_tier = ?, first_token_at = ?, finished_at = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?,
           reasoning_tokens = ?, cost_micro = ?, raw_path = ?, output_path = ?
         WHERE id = ? AND status = 'started'`,
        f.status, f.error ?? null, f.httpStatus ?? r?.httpStatus ?? null, r?.stopReason ?? null, r?.servedModel ?? null,
        r?.servedProvider ?? null, r?.serviceTier ?? null, r?.firstTokenAt ?? null, clock.now(),
        f.inputTokens ?? u?.promptTokens ?? null, u?.cachedTokens ?? null, f.outputTokens ?? u?.completionTokens ?? null,
        u?.reasoningTokens ?? null, f.settle?.actual ?? null, f.rawRef?.path ?? null, f.outputRef?.path ?? null, callId,
      );
    });
  }

  // Why a call must not be reserved or sent now, or null.
  function notSendable(ctx: { signal: AbortSignal; isCurrent?: () => boolean }): { status: CallStatus; error: string } | null {
    if (ctx.signal.aborted) return { status: abortStatus(ctx.signal), error: 'aborted before sending' };
    if (!ownsDb(db, o.bootId)) return { status: 'aborted', error: 'instance lost before sending' };
    if (ctx.isCurrent && !ctx.isCurrent()) return { status: 'aborted', error: 'caller not current before sending' };
    return null;
  }

  function dirOf(ctxDir: string, callId: number): string {
    return ctxDir.split(CALL_DIR_TOKEN).join(String(callId));
  }

  async function runOpenRouter(kind: 'editor' | 'segmenter' | 'rerun' | 'explain' | 'calibrate', body: OrRequestBody, ctx: CallCtx): Promise<RunOutcome> {
    const m = o.policy.frozen(kind);
    const callId = start(kind, 'openrouter', String(body.model), m.endpoint, orConfigSha(body), ctx);
    let budgetId: number | null = null;
    let done = false;
    const end = (f: Finish, output: unknown = null): RunOutcome => {
      finish(callId, budgetId, f);
      done = true;
      return { callId, status: f.status, result: f.result ?? null, output };
    };
    try {
      const dir = dirOf(ctx.artifactDir, callId);
      const before = notSendable(ctx);
      if (before) {
        writeRequest(callId, dir, body);
        return end(before);
      }

      const pol = await o.policy.check(kind, body);
      if (!pol.ok) {
        writeRequest(callId, dir, body);
        return end({ status: 'policy_denied', error: pol.reason });
      }
      // The body names the primary endpoint (configuration hashes and caches do not depend on the endpoint used); the
      // call itself is pinned to the endpoint the policy approved, and priced at its frozen price.
      const route = pol.route;
      const priced = { ...m, ...route };
      if (route.endpoint !== m.endpoint) {
        body = { ...body, provider: expectedProvider(route) };
        db.run('UPDATE model_calls SET endpoint = ? WHERE id = ?', route.endpoint, callId);
      }
      writeRequest(callId, dir, body);
      const beforeReserve = notSendable(ctx);
      if (beforeReserve) return end(beforeReserve);

      const res = reserve(callId, kind, orEstimateMicro(body, priced));
      if (!res.ok) return end({ status: 'budget_denied', error: res.why });
      budgetId = res.id;

      const beforeSend = notSendable(ctx);
      if (beforeSend) return end({ ...beforeSend, settle: { actual: 0, source: 'zero' } });   // reserved, but nothing sent

      const raw = artifacts.openStream(`${dir}/raw.sse`);
      let r: OrResult;
      try {
        r = await o.openRouter.complete(body, { signal: ctx.signal, onChunk: (c) => raw.write(c) });
      } catch (e) {
        // A port must not throw; treat it as a transport failure after sending (billing unknown).
        r = { httpStatus: null, text: '', stopReason: null, usage: null, servedModel: null, servedProvider: null,
          serviceTier: null, error: `transport (${(e as Error)?.name ?? 'error'})`, aborted: ctx.signal.aborted,
          firstTokenAt: null, finishedAt: clock.now() };
      }
      const rawRef = raw.close();

      // Settlement: billed cost > usage computed from frozen prices > 4xx before any token (zero) > unknown.
      let settle: Finish['settle'];
      if (r.usage) {
        const a = orActualMicro(r.usage, priced);
        settle = { actual: a.micro, source: a.source };
      } else if (r.httpStatus !== null && r.httpStatus >= 400 && r.httpStatus < 500 && r.firstTokenAt === null) {
        settle = { actual: 0, source: 'zero' };
      } else {
        settle = { actual: null, source: null };
      }

      let status: CallStatus;
      let error: string | null = r.error;
      let output: unknown = null;
      if (r.aborted) status = abortStatus(ctx.signal);
      else if (r.httpStatus === null) status = 'transport_error';
      else if (r.httpStatus < 200 || r.httpStatus > 299) status = 'http_error';
      else if (r.error) status = r.error.startsWith('transport') ? 'transport_error' : 'http_error';
      else if (r.servedModel !== pol.expect.model || r.servedProvider?.toLowerCase() !== pol.expect.provider.toLowerCase() ||
               (pol.expect.serviceTier !== null && r.serviceTier !== pol.expect.serviceTier)) {
        status = 'policy_denied';
        error = `served ${r.servedModel ?? '?'} / ${r.servedProvider ?? '?'} / ${r.serviceTier ?? '?'} outside the frozen configuration`;
      } else if (!r.stopReason || !OK_STOP.has(r.stopReason)) status = 'truncated';
      else {
        try {
          output = JSON.parse(r.text);
          status = 'ok';
        } catch {
          status = 'invalid_json';
        }
      }
      let outputRef: ArtifactRef | null = null;
      if (status === 'ok') {
        outputRef = artifacts.writeJson(`${dir}/output.json`, output);
        if (ctx.signal.aborted || (ctx.isCurrent && !ctx.isCurrent())) {
          status = 'late';
          error = 'result arrived after the caller gave up';
          output = null;
        }
      }
      return end({ status, error, result: r, rawRef, outputRef, settle }, output);
    } catch (e) {
      if (!done) {
        // Internal failure (artifact I/O, DB): close the call; an open reservation becomes 'unknown'.
        try {
          finish(callId, budgetId, { status: 'transport_error', error: `internal: ${(e as Error)?.name ?? 'error'}`,
            settle: { actual: null, source: null } });
        } catch {
          // recovery at the next start marks it 'interrupted'
        }
      }
      throw e;
    }
  }

  async function runJev(req: JevRequest, ctx: { messageSeq: number; signal: AbortSignal }) {
    const configSha = sha256(canonicalJson({ model: req.model, questions: req.questions }));
    const callId = start('jev', JEV_PROVIDER, req.model, JEV_ENDPOINT, configSha, ctx);
    let budgetId: number | null = null;
    let done = false;
    const end = (f: Finish, answers: Record<string, unknown> | null = null) => {
      finish(callId, budgetId, f);
      done = true;
      return { callId, status: f.status, answers };
    };
    try {
      const dir = `calls/${callId}`;
      writeRequest(callId, dir, req);
      if (!o.jev) return end({ status: 'policy_denied', error: 'Jev disabled' });
      const before = notSendable(ctx);
      if (before) return end(before);

      const res = reserve(callId, 'jev', jevEstimateMicro(req, o.config.jevReserveUsdPerMTok));
      if (!res.ok) return end({ status: 'budget_denied', error: res.why });
      budgetId = res.id;

      let response: { model: string; answers: Record<string, unknown>; usage: unknown };
      try {
        response = await o.jev.classify(req, ctx.signal);
      } catch (e) {
        const je = e instanceof JevError ? (e as JevError & { status?: number; kind?: string }) : null;
        const httpStatus = typeof je?.status === 'number' ? je.status : null;
        let status: CallStatus;
        if (ctx.signal.aborted) status = abortStatus(ctx.signal);
        else if (je?.kind === 'http' || httpStatus !== null) status = 'http_error';
        else if (je?.kind === 'invalid') status = 'invalid_json';
        else status = 'transport_error';
        const zero = httpStatus !== null && httpStatus >= 400 && httpStatus < 500;
        return end({
          // Technical facts only: a Jev error message may echo the request (mail text).
          status, httpStatus, error: je ? `jev ${je.kind ?? 'error'}${httpStatus !== null ? ` ${httpStatus}` : ''}` : `transport (${(e as Error)?.name ?? 'error'})`,
          settle: zero ? { actual: 0, source: 'zero' } : { actual: null, source: null },
        });
      }
      const rawRef = artifacts.writeJson(`${dir}/raw.json`, response);
      const t = jevTokens(response.usage);
      const actual = jevActualMicro(t, o.config.jevPriceUsdPerMTok);
      const settle: Finish['settle'] = actual === null ? { actual: null, source: null } : { actual, source: 'computed' };
      const late = ctx.signal.aborted;
      return end({
        status: late ? 'late' : 'ok', error: late ? 'result arrived after the caller gave up' : null, httpStatus: 200,
        rawRef, inputTokens: t.inputTokens, outputTokens: t.outputTokens, settle,
        result: { httpStatus: 200, text: '', stopReason: null, usage: null, servedModel: response.model ?? null,
          servedProvider: JEV_PROVIDER, serviceTier: null, error: null, aborted: false, firstTokenAt: null, finishedAt: clock.now() },
      }, late ? null : response.answers);
    } catch (e) {
      if (!done) {
        try {
          finish(callId, budgetId, { status: 'transport_error', error: `internal: ${(e as Error)?.name ?? 'error'}`,
            settle: { actual: null, source: null } });
        } catch {
          // see runOpenRouter
        }
      }
      throw e;
    }
  }

  return { runOpenRouter, runJev };
}
