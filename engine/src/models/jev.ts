// Jev (TypeSafe System One) port over the test tool's client (src/jev.js, architecture §4).
// Data-processing terms of TypeSafe are not documented yet (user decision 3): Jev runs, the bootstrap
// report lists the terms as pending. Input = subject + body after URL masking, secret/code redaction and
// normalization (TextPipeline.jevText); no sender, account or id.
import { buildRequest, createJev, JEV_ENDPOINT, JevError } from '../../../src/jev.js';
import type { JevPort, JevRequest, RawMessage, TextPipeline } from '../types.ts';

export { JEV_ENDPOINT, JevError };
export const JEV_PROVIDER = 'typesafe';
// Data-processing terms of TypeSafe (ZDR, retention, training) are not documented yet; the user will supply
// them. Until then reports show them as pending; Jev is NOT gated on this (user decision 3, 2026-11-26).
export const JEV_TERMS_STATUS = 'pending' as const;
export const JEV_INPUT_VERSION = 3;            // jev_results.jev_input_version (v1 = test tool without redaction,
                                               // v2 = T11–T20 redaction, v3 = + KEYWORD_CODE_EXTRA and the leak check)

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function createJevPort(o: { apiKey: string | null; fetch?: FetchLike }): JevPort {
  const f = o.fetch;
  const classify = createJev({
    apiKey: o.apiKey,
    fetch: f ? ((u: string | URL | Request, i?: RequestInit) => f(String(u), i ?? {})) : globalThis.fetch,
  });
  return {
    async classify(req, signal) {
      if (!o.apiKey) throw new JevError('Jev: TYPESAFE_API_KEY missing', undefined, 'transport');
      return classify(req, signal);
    },
  };
}

// Exact Jev request for one message. jevText() already masks URLs, redacts secrets/codes and normalizes;
// buildRequest re-applies prepareAiText, which is idempotent on that text, and adds the L0 v3 questions.
export function jevRequest(pipeline: Pick<TextPipeline, 'jevText'>, raw: RawMessage): JevRequest {
  return buildRequest(pipeline.jevText(raw)) as JevRequest;
}
