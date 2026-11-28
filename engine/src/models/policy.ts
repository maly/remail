import { canonicalJson } from '../artifacts.ts';
import { OPENROUTER_PROVIDER, routesOf, type FrozenModels, type FrozenOrModel, type FrozenRoute } from '../config.ts';
import type { Clock, Ms, OpenRouterPort, OrRequestBody } from '../types.ts';

// Routing policy enforced before every OpenRouter call (architecture §9, spec §11). A call that does not
// satisfy every condition is refused (`policy_denied`) and nothing is sent:
//  - the request body pins exactly the approved endpoint with ZDR, data_collection deny, no fallbacks and
//    require_parameters, the frozen model, stream + usage, and nothing else (no tools, no temperature);
//  - live facts: the endpoint is on /endpoints/zdr, active, supports reasoning and response_format, its max output
//    covers max_tokens, its tier and price equal the frozen ones, and the model supports the requested reasoning
//    effort (segmenter: 'none').
// The body names the primary endpoint. The check walks the approved endpoints in order (primary, then fallbacks,
// config.ts) and returns the first that passes; the runner pins the call to it. Facts that pass are cached for 1 h,
// facts with a problem for 1 min, so a recovered primary is used again soon. Facts that cannot be fetched refuse the
// call (nothing is cached).
// After the call the runner compares the served model/provider/tier with `expect` (see runner.ts).

export const POLICY_TTL_MS = 3_600_000;
export const POLICY_NEG_TTL_MS = 60_000;
const PRICE_EPS = 1e-9;
const ALLOWED_KEYS = new Set(['model', 'max_tokens', 'stream', 'reasoning', 'provider', 'response_format', 'usage', 'messages']);

export type OrKind = 'editor' | 'segmenter' | 'rerun' | 'explain' | 'calibrate';

export interface PolicyExpect { model: string; provider: string; serviceTier: string | null }   // null tier: not compared
export type PolicyResult = { ok: true; expect: PolicyExpect; route: FrozenRoute } | { ok: false; reason: string };

export interface Policy {
  check(kind: OrKind, body: OrRequestBody): Promise<PolicyResult>;
  frozen(kind: OrKind): FrozenOrModel;
}

interface Facts {
  at: Ms;
  problems: string[];               // problems independent of the request body
  maxOut: number;
  efforts: string[];
  provider: string;
}

export function expectedProvider(m: Pick<FrozenRoute, 'endpoint'>): Record<string, unknown> {
  return { ...OPENROUTER_PROVIDER, only: [m.endpoint] };
}

// Request-body rules (pure, no network).
export function bodyProblems(body: OrRequestBody, m: FrozenOrModel): string[] {
  const p: string[] = [];
  const b = body as unknown as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!ALLOWED_KEYS.has(k)) p.push(`unexpected request field ${k}`);
  if (b.model !== m.model) p.push('model is not the frozen model');
  if (b.stream !== true) p.push('stream must be true');
  if ((b.usage as { include?: unknown } | undefined)?.include !== true) p.push('usage.include must be true');
  let providerOk = false;
  try {
    providerOk = canonicalJson(b.provider) === canonicalJson(expectedProvider(m));
  } catch {
    providerOk = false;
  }
  if (!providerOk) p.push('provider routing is not the approved endpoint with zdr, data_collection deny, no fallbacks, require_parameters');
  if (!Number.isInteger(b.max_tokens) || (b.max_tokens as number) < 1) p.push('max_tokens must be a positive integer');
  if (typeof (b.reasoning as { effort?: unknown } | undefined)?.effort !== 'string') p.push('reasoning.effort missing');
  if ((b.response_format as { type?: unknown } | undefined)?.type !== 'json_schema') p.push('response_format must be json_schema');
  const msgs = b.messages;
  if (!Array.isArray(msgs) || msgs.length === 0 ||
      !msgs.every((x) => x && (x.role === 'system' || x.role === 'user') && typeof x.content === 'string' &&
        Object.keys(x).length === 2)) {
    p.push('messages must be system/user text only');
  }
  return p;
}

const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);

export function createPolicy(o: { port: OpenRouterPort; clock: Clock; models: FrozenModels; ttlMs?: number; negTtlMs?: number }): Policy {
  const ttl = o.ttlMs ?? POLICY_TTL_MS;
  const negTtl = o.negTtlMs ?? POLICY_NEG_TTL_MS;
  const cache = new Map<string, Facts>();
  const frozen = (kind: OrKind): FrozenOrModel =>
    (kind === 'segmenter' ? o.models.segmenter : kind === 'explain' ? o.models.explainer
      : kind === 'calibrate' ? o.models.analyst : o.models.editor);
  const keyOf = (m: FrozenOrModel, r: FrozenRoute) => `${m.model}|${r.endpoint}`;
  const fresh = (f: Facts | undefined): f is Facts =>
    !!f && o.clock.now() - f.at < (f.problems.length ? negTtl : ttl);

  // One fetch of the three lists refreshes the facts of every approved endpoint of the model.
  async function load(m: FrozenOrModel): Promise<void> {
    const [zdr, eps, models] = await Promise.all([
      o.port.get('/endpoints/zdr'),
      o.port.get(`/models/${m.model}/endpoints`),
      o.port.get('/models'),
    ]);
    const zdrList = ((zdr as { data?: unknown })?.data ?? []) as Array<Record<string, unknown>>;
    const epList = ((eps as { data?: { endpoints?: unknown } })?.data?.endpoints ?? []) as Array<Record<string, unknown>>;
    const modelList = ((models as { data?: unknown })?.data ?? []) as Array<Record<string, unknown>>;
    const md = Array.isArray(modelList) ? modelList.find((x) => x?.id === m.model) : undefined;
    const effortsRaw = (md?.reasoning as { supported_efforts?: unknown } | undefined)?.supported_efforts;
    const efforts = Array.isArray(effortsRaw) ? effortsRaw.filter((x): x is string => typeof x === 'string') : [];
    const at = o.clock.now();
    for (const r of routesOf(m)) {
      const problems: string[] = [];
      const z = Array.isArray(zdrList) ? zdrList.find((x) => x?.model_id === m.model && x?.tag === r.endpoint) : undefined;
      if (!z) problems.push('endpoint is not on the ZDR list');
      const ep = Array.isArray(epList) ? epList.find((x) => x?.tag === r.endpoint) : undefined;
      let maxOut = 0;
      let provider = '';
      if (!ep) problems.push('endpoint not found');
      else {
        if (ep.status !== 0) problems.push(`endpoint status ${String(ep.status)}`);
        const params = Array.isArray(ep.supported_parameters) ? ep.supported_parameters : [];
        for (const k of ['reasoning', 'response_format']) if (!params.includes(k)) problems.push(`endpoint lacks ${k}`);
        const pricing = (ep.pricing ?? {}) as Record<string, unknown>;
        const pin = num(pricing.prompt) * 1e6;
        const pout = num(pricing.completion) * 1e6;
        if (!(Math.abs(pin - r.priceInUsdPerMTok) < PRICE_EPS) || !(Math.abs(pout - r.priceOutUsdPerMTok) < PRICE_EPS)) {
          problems.push('endpoint price differs from the frozen price');
        }
        maxOut = num(ep.max_completion_tokens);
        if (!Number.isFinite(maxOut)) maxOut = 0;
        provider = typeof ep.provider_name === 'string' ? ep.provider_name : '';
        if (!provider) problems.push('endpoint provider unknown');
      }
      if (!md) problems.push('model not listed');
      if (z || ep) {
        const rawTier = z && 'service_tier' in z ? z.service_tier : ep?.service_tier;
        const tier = typeof rawTier === 'string' && rawTier ? rawTier : null;
        if (tier !== r.serviceTier) problems.push(`service tier ${tier ?? 'none'} differs from the frozen ${r.serviceTier ?? 'none'}`);
      }
      cache.set(keyOf(m, r), { at, problems, maxOut, efforts, provider });
    }
  }

  return {
    frozen,
    async check(kind, body) {
      const m = frozen(kind);
      const bp = bodyProblems(body, m);
      if (bp.length) return { ok: false, reason: bp.join('; ') };
      const refused: string[] = [];
      let loaded = false;
      for (const r of routesOf(m)) {
        let f = cache.get(keyOf(m, r));
        if (!fresh(f) && !loaded) {
          try {
            await load(m);
          } catch (e) {
            // Facts could not be verified: never call. The message is technical (paths and statuses only).
            return { ok: false, reason: `policy check failed: ${(e as Error)?.message ?? 'unknown'}`.slice(0, 200) };
          }
          loaded = true;
          f = cache.get(keyOf(m, r));
        }
        if (!f) continue;
        const p = [...f.problems];
        if (body.max_tokens > f.maxOut) p.push('max_tokens exceeds the endpoint max output');
        if (!f.efforts.includes(body.reasoning.effort)) p.push(`reasoning effort ${body.reasoning.effort} not supported`);
        if (!p.length) return { ok: true, route: r, expect: { model: m.model, provider: f.provider, serviceTier: r.serviceTier } };
        refused.push(`${r.endpoint}: ${p.join('; ')}`);
      }
      return { ok: false, reason: refused.join(' | ').slice(0, 500) };
    },
  };
}
