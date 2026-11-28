import { DIMENSIONS, JevError } from '../../../src/jev.js';
import type { JevPort, JevRequest } from '../../src/types.ts';

// Scripted JevPort for tests; never touches the network. An unscripted call throws.

export interface JevScripted {
  choices?: Record<string, string>;     // e.g. { message_type: 'Autentizace' }; others take the first option
  usage?: unknown;                      // default { input_tokens: 4000, output_tokens: 5 }
  error?: { status?: number; kind: 'http' | 'transport' | 'invalid' };
  hang?: boolean;                       // waits until the signal aborts
}

export function jevAnswers(choices: Record<string, string> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of DIMENSIONS as unknown as Array<{ key: string; options: Record<string, string> }>) {
    const options = Object.keys(d.options);
    const choice = choices[d.key] ?? options[0];
    out[d.key] = {
      type: 'choice', choice, confidence: 0.9,
      probabilities: Object.fromEntries(options.map((o) => [o, o === choice ? 0.9 : 0.1 / (options.length - 1)])),
    };
  }
  return out;
}

export class FakeJev implements JevPort {
  readonly script: JevScripted[] = [];
  readonly requests: JevRequest[] = [];

  push(...s: JevScripted[]): this {
    this.script.push(...s);
    return this;
  }

  async classify(req: JevRequest, signal?: AbortSignal) {
    const s = this.script.shift();
    if (!s) throw new Error('FakeJev: unexpected classify() call (network is disabled in tests)');
    this.requests.push(structuredClone(req));
    if (s.hang) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new JevError('Jev: volání přerušeno', undefined, 'transport');
    }
    if (s.error) throw new JevError(`Jev: scripted ${s.error.kind}`, s.error.status, s.error.kind);
    return { model: req.model, answers: jevAnswers(s.choices), usage: s.usage ?? { input_tokens: 4000, output_tokens: 5 } };
  }
}
