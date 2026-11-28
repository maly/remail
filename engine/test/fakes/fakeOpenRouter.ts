import { createSseParser } from '../../src/models/openrouter.ts';
import type { Clock, OpenRouterPort, OrRequestBody, OrResult } from '../../src/types.ts';

// Scripted OpenRouterPort for tests. Never touches the network: an unscripted call throws.
// Responses are produced as real SSE text (written through onChunk) and parsed by the production parser.

export const MODEL = 'deepseek/deepseek-v4.1-flash-1017';
export const ENDPOINT = 'deepinfra/fp8/priority';
export const EXPLAIN_MODEL = 'deepseek/deepseek-v4-pro-0813';      // FROZEN_MODELS.explainer

export interface Scripted {
  content?: string;                       // output text (default '{"cuts":[]}')
  stop?: string | null;                   // finish_reason (default 'stop'); null = none sent
  usage?: Record<string, unknown> | null; // raw OpenRouter usage (default: with cost); null = none sent
  httpStatus?: number;                    // non-2xx: error before any token
  streamError?: string;                   // SSE error event after the content
  served?: { model?: string; provider?: string; tier?: string };
  hang?: boolean;                         // waits until the signal aborts
  delayMs?: number;                       // completes after delayMs on the fake clock
  ignoreAbort?: boolean;                  // with delayMs: completes even after an abort (late result)
  transportError?: boolean;               // fetch-level failure, nothing received
}

export const DEFAULT_USAGE = {
  prompt_tokens: 1000, completion_tokens: 50, cost: 0.000169,
  prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 },
};

export function policyFacts() {
  return {
    zdr: { data: [{ model_id: MODEL, tag: ENDPOINT, provider_name: 'DeepInfra', service_tier: 'priority' },
      { model_id: EXPLAIN_MODEL, tag: ENDPOINT, provider_name: 'DeepInfra', service_tier: 'priority' }] },
    endpoints: {
      data: {
        endpoints: [{
          tag: ENDPOINT, provider_name: 'DeepInfra', status: 0, max_completion_tokens: 393216,
          supported_parameters: ['reasoning', 'response_format', 'max_tokens'],
          pricing: { prompt: '0.000000147', completion: '0.000000441', input_cache_read: '0.00000000441' },
        }],
      },
    },
    models: { data: [{ id: MODEL, reasoning: { supported_efforts: ['max', 'high', 'low', 'none'] } },
      { id: EXPLAIN_MODEL, reasoning: { supported_efforts: ['max', 'high', 'low', 'none'] } }] },
    // Endpoints of the explainer model (the primary only).
    explainEndpoints: {
      data: {
        endpoints: [{
          tag: ENDPOINT, provider_name: 'DeepInfra', status: 0, max_completion_tokens: 393216,
          supported_parameters: ['reasoning', 'response_format', 'max_tokens'],
          pricing: { prompt: '0.00000195', completion: '0.0000039' },
        }],
      },
    },
  };
}

export class FakeOpenRouter implements OpenRouterPort {
  readonly script: Scripted[] = [];
  readonly bodies: OrRequestBody[] = [];
  facts = policyFacts();
  getCalls = 0;
  failGet = false;
  #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  push(...s: Scripted[]): this {
    this.script.push(...s);
    return this;
  }

  get completeCalls(): number {
    return this.bodies.length;
  }

  async get(path: string): Promise<unknown> {
    this.getCalls++;
    if (this.failGet) throw new Error(`OpenRouter GET ${path}: HTTP 503`);
    if (path === '/endpoints/zdr') return structuredClone(this.facts.zdr);
    if (path === '/models') return structuredClone(this.facts.models);
    if (path === `/models/${MODEL}/endpoints`) return structuredClone(this.facts.endpoints);
    if (path === `/models/${EXPLAIN_MODEL}/endpoints`) return structuredClone(this.facts.explainEndpoints);
    throw new Error(`FakeOpenRouter: unexpected GET ${path}`);
  }

  complete(body: OrRequestBody, c: { signal: AbortSignal; onChunk(s: string): void }): Promise<OrResult> {
    const s = this.script.shift();
    if (!s) throw new Error('FakeOpenRouter: unexpected complete() call (network is disabled in tests)');
    this.bodies.push(structuredClone(body));
    const clock = this.#clock;
    const p = createSseParser(clock);
    const emit = (text: string) => {
      c.onChunk(text);
      p.feed(text);
    };
    const base = (httpStatus: number | null, extra: Partial<OrResult> = {}): OrResult => ({
      httpStatus, text: p.state.text, stopReason: p.state.stopReason, usage: p.state.usage,
      servedModel: p.state.servedModel, servedProvider: p.state.servedProvider, serviceTier: p.state.serviceTier,
      error: p.state.error, aborted: false, firstTokenAt: p.state.firstTokenAt, finishedAt: clock.now(), ...extra,
    });

    const full = (): OrResult => {
      if (s.transportError) return base(null, { error: 'transport (ECONNRESET)' });
      if (s.httpStatus && (s.httpStatus < 200 || s.httpStatus > 299)) {
        c.onChunk(`# HTTP ${s.httpStatus}\n{"error":{"message":"scripted"}}\n`);
        return base(s.httpStatus, { error: `HTTP ${s.httpStatus}: scripted` });
      }
      const head = { id: 'gen-1', model: s.served?.model ?? body.model, provider: s.served?.provider ?? 'DeepInfra' };
      const content = s.content ?? '{"cuts":[]}';
      const half = Math.ceil(content.length / 2);
      for (const piece of [content.slice(0, half), content.slice(half)]) {
        emit(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
      }
      if (s.streamError) emit(`data: ${JSON.stringify({ ...head, error: { code: 502, message: s.streamError } })}\n\n`);
      const usage = s.usage === undefined ? DEFAULT_USAGE : s.usage;
      const stop = s.stop === undefined ? 'stop' : s.stop;
      emit(`data: ${JSON.stringify({
        ...head, service_tier: s.served?.tier ?? 'priority',
        choices: [{ index: 0, delta: { content: '' }, finish_reason: stop }], ...(usage ? { usage } : {}),
      })}\n\n`);
      emit('data: [DONE]\n\n');
      p.end();
      return base(200);
    };

    if (s.hang) {
      return new Promise((resolve) => {
        const done = () => resolve(base(null, { aborted: true, error: 'aborted' }));
        if (c.signal.aborted) done();
        else c.signal.addEventListener('abort', done, { once: true });
      });
    }
    if (s.delayMs !== undefined) {
      return new Promise((resolve) => {
        const h = clock.setTimeout(() => resolve(full()), s.delayMs!);
        if (!s.ignoreAbort) {
          c.signal.addEventListener('abort', () => {
            clock.clearTimeout(h);
            resolve(base(null, { aborted: true, error: 'aborted' }));
          }, { once: true });
        }
      });
    }
    return Promise.resolve(full());
  }
}
