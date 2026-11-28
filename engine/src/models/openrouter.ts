import type { Clock, Ms, OpenRouterPort, OrRequestBody, OrResult, OrUsage } from '../types.ts';

// OpenRouter HTTP client (OpenRouterPort): one attempt per call, no retries, streaming SSE.
// Pattern: spike/t18/scripts/llm-t18.mjs (callModel/onOpenRouter) plus AbortSignal (D8) and an injected Clock.
// The API key travels only in the Authorization header; it is never stored, logged or put into errors.

export const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface OpenRouterOptions {
  apiKey: string | null;
  clock: Clock;
  fetch?: FetchLike;
  baseUrl?: string;
}

// Usage usable for settlement, or null (review C2: missing or invalid is NOT zero). Usable = a valid billed cost
// (finite, ≥ 0), or complete token counts (prompt and completion: non-negative integers). Without either, the runner
// settles the reservation as 'unknown'. With a billed cost but no token counts, the counts are reported as 0
// (informational only; the cost decides). Cached/reasoning details are optional.
const tokenCount = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
export function toOrUsage(u: unknown): OrUsage | null {
  if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
  const r = u as {
    prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown }; completion_tokens_details?: { reasoning_tokens?: unknown };
  };
  const costUsd = typeof r.cost === 'number' && Number.isFinite(r.cost) && r.cost >= 0 ? r.cost : null;
  const prompt = tokenCount(r.prompt_tokens);
  const completion = tokenCount(r.completion_tokens);
  if (costUsd === null && (prompt === null || completion === null)) return null;
  return {
    promptTokens: prompt ?? 0,
    cachedTokens: tokenCount(r.prompt_tokens_details?.cached_tokens) ?? 0,
    completionTokens: completion ?? 0,
    reasoningTokens: tokenCount(r.completion_tokens_details?.reasoning_tokens) ?? 0,
    costUsd,
  };
}

// Review C5: provider error texts may quote mail content. Only a short known code (token, or HTTP-like number) is kept;
// the raw response stays in the protected raw artifact (onChunk).
const safeCode = (c: unknown): string | null =>
  (typeof c === 'number' && Number.isSafeInteger(c)) || (typeof c === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(c)) ? String(c) : null;

// Incremental parser of an OpenRouter chat-completions SSE stream.
export function createSseParser(clock: Clock) {
  const st = {
    text: '', stopReason: null as string | null, usage: null as OrUsage | null,
    servedModel: null as string | null, servedProvider: null as string | null, serviceTier: null as string | null,
    error: null as string | null, firstTokenAt: null as Ms | null,
  };
  let buf = '';

  function onEvent(ev: Record<string, unknown>): void {
    const err = ev.error as { code?: unknown } | undefined;
    if (err) {
      const code = safeCode(err.code);
      st.error = code ? `stream error (code ${code})` : 'stream error';
    }
    if (typeof ev.model === 'string') st.servedModel = ev.model;
    if (typeof ev.provider === 'string') st.servedProvider = ev.provider;
    if (typeof ev.service_tier === 'string') st.serviceTier = ev.service_tier;
    const ch = (ev.choices as Array<Record<string, unknown>> | undefined)?.[0];
    const delta = ch?.delta as { content?: unknown; reasoning?: unknown } | undefined;
    if ((typeof delta?.reasoning === 'string' && delta.reasoning) || (typeof delta?.content === 'string' && delta.content)) {
      st.firstTokenAt ??= clock.now();
    }
    if (typeof delta?.content === 'string') st.text += delta.content;
    if (typeof ch?.finish_reason === 'string') st.stopReason = ch.finish_reason;
    // A later incomplete usage never overwrites an earlier usable one (review C2).
    if (ev.usage) st.usage = toOrUsage(ev.usage) ?? st.usage;
  }

  function line(raw: string): void {
    const l = raw.trimEnd();
    if (!l.startsWith('data:')) return;           // ': OPENROUTER PROCESSING' comments, event:, id:
    const data = l.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let ev: unknown;
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    if (ev && typeof ev === 'object') onEvent(ev as Record<string, unknown>);
  }

  return {
    state: st,
    feed(chunk: string): void {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        line(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    },
    end(): void {
      if (buf) line(buf);
      buf = '';
    },
  };
}

function headers(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
}

function transportReason(e: unknown): string {
  const x = e as { name?: string; cause?: { code?: string } } | null;
  return x?.cause?.code ?? x?.name ?? 'unknown';
}

export function createOpenRouter(o: OpenRouterOptions): OpenRouterPort {
  const doFetch: FetchLike = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const base = o.baseUrl ?? OPENROUTER_BASE;
  const clock = o.clock;

  return {
    async get(path) {
      if (!/^\/(endpoints\/zdr|models|models\/[A-Za-z0-9._\-/:]+\/endpoints)$/.test(path)) {
        throw new Error('OpenRouter: path not allowed');
      }
      if (!o.apiKey) throw new Error('OpenRouter: OPENROUTER_API_KEY missing');
      let res: Response;
      try {
        res = await doFetch(`${base}${path}`, { method: 'GET', headers: headers(o.apiKey), signal: AbortSignal.timeout(30_000) });
      } catch (e) {
        throw new Error(`OpenRouter GET ${path}: transport (${transportReason(e)})`);
      }
      if (!res.ok) throw new Error(`OpenRouter GET ${path}: HTTP ${res.status}`);
      return res.json();
    },

    async complete(body: OrRequestBody, c): Promise<OrResult> {
      const p = createSseParser(clock);
      const result = (httpStatus: number | null, extra: Partial<OrResult> = {}): OrResult => ({
        httpStatus, text: p.state.text, stopReason: p.state.stopReason, usage: p.state.usage,
        servedModel: p.state.servedModel, servedProvider: p.state.servedProvider, serviceTier: p.state.serviceTier,
        error: p.state.error, aborted: false, firstTokenAt: p.state.firstTokenAt, finishedAt: clock.now(), ...extra,
      });
      if (!o.apiKey) return result(null, { error: 'OPENROUTER_API_KEY missing' });
      if (c.signal.aborted) return result(null, { aborted: true, error: 'aborted before sending' });

      let res: Response;
      try {
        res = await doFetch(`${base}/chat/completions`, {
          method: 'POST', headers: headers(o.apiKey), body: JSON.stringify(body), signal: c.signal,
        });
      } catch (e) {
        if (c.signal.aborted) return result(null, { aborted: true, error: 'aborted' });
        return result(null, { error: `transport (${transportReason(e)})` });
      }

      if (!res.ok || !res.body) {
        let text = '';
        try {
          text = await res.text();
        } catch {
          // body unreadable; status is enough
        }
        c.onChunk(`# HTTP ${res.status}\n${text}\n`);
        let code: string | null = null;
        try {
          code = safeCode((JSON.parse(text) as { error?: { code?: unknown } }).error?.code);
        } catch {
          // not JSON
        }
        return result(res.status, { error: `HTTP ${res.status}${code ? ` (code ${code})` : ''}`, aborted: c.signal.aborted });
      }

      const decoder = new TextDecoder();
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          const s = decoder.decode(chunk, { stream: true });
          c.onChunk(s);
          p.feed(s);
        }
        const tail = decoder.decode();
        if (tail) {
          c.onChunk(tail);
          p.feed(tail);
        }
        p.end();
      } catch (e) {
        p.end();
        if (c.signal.aborted) return result(res.status, { aborted: true });
        return result(res.status, { error: `transport: stream interrupted (${transportReason(e)})` });
      }
      return result(res.status);
    },
  };
}
