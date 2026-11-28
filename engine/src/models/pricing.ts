import type { FrozenOrModel } from '../config.ts';
import type { JevRequest, Micro, OrRequestBody, OrUsage } from '../types.ts';

// Cost estimates and settlement amounts (architecture §9). µUSD = tokens × USD per million tokens.

export const utf8Bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

// Rounds up, but tolerates binary floating-point noise (3528.0000000004 → 3528).
function ceilMicro(v: number): Micro {
  return Math.max(0, Math.ceil(v - 1e-6));
}

// Upper bound of one OpenRouter call. A token never covers less than one UTF-8 byte, so the request
// bytes (+1024 for chat-template overhead) bound the input tokens; the output is bounded by max_tokens.
export function orEstimateMicro(body: OrRequestBody, m: FrozenOrModel): Micro {
  const inBound = utf8Bytes(JSON.stringify(body)) + 1024;
  return ceilMicro(inBound * m.priceInUsdPerMTok + body.max_tokens * m.priceOutUsdPerMTok);
}

// Actual cost from usage: OpenRouter's billed `cost` when present, otherwise computed from the frozen
// prices (cached input tokens charged at the full input price, i.e. conservatively). Neither a valid cost nor valid
// token counts → { null, null } = 'unknown': the reservation stays counted (review C2, spec §9).
const validTokens = (v: number) => Number.isSafeInteger(v) && v >= 0;
export function orActualMicro(u: OrUsage, m: FrozenOrModel):
  { micro: Micro; source: 'billed' | 'computed' } | { micro: null; source: null } {
  if (u.costUsd !== null && Number.isFinite(u.costUsd) && u.costUsd >= 0) {
    return { micro: ceilMicro(u.costUsd * 1_000_000), source: 'billed' };
  }
  if (!validTokens(u.promptTokens) || !validTokens(u.completionTokens)) return { micro: null, source: null };
  return {
    micro: ceilMicro(u.promptTokens * m.priceInUsdPerMTok + u.completionTokens * m.priceOutUsdPerMTok),
    source: 'computed',
  };
}

// Jev billing is not documented: reserve bytes(request) × a conservative rate (JEV_RESERVE_USD_PER_MTOK).
export function jevEstimateMicro(req: JevRequest, reserveUsdPerMTok: number): Micro {
  return ceilMicro(utf8Bytes(JSON.stringify(req)) * reserveUsdPerMTok);
}

export interface JevTokens { inputTokens: number | null; outputTokens: number | null }

export function jevTokens(usage: unknown): JevTokens {
  const u = (usage ?? {}) as { input_tokens?: unknown; output_tokens?: unknown };
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  return { inputTokens: n(u.input_tokens), outputTokens: n(u.output_tokens) };
}

// null → the reservation settles as 'unknown' (no known price, or no usable usage).
export function jevActualMicro(t: JevTokens, priceUsdPerMTok: number | null): Micro | null {
  if (priceUsdPerMTok === null || t.inputTokens === null) return null;
  return ceilMicro((t.inputTokens + (t.outputTokens ?? 0)) * priceUsdPerMTok);
}
