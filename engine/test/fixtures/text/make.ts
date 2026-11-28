import { readFileSync } from 'node:fs';
import type { RawMessage } from '../../../src/types.ts';

// Synthetic message fixtures (no personal mail).
export const fixture = (name: string): string =>
  readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

export function raw(seq: number, body: string, o: Partial<RawMessage> = {}): RawMessage {
  return {
    seq, account: 'me@example.com', gmailId: `g${seq}`, internalDate: Date.UTC(2026, 10, 26, 5, seq),
    contentStatus: 'ok', from: 'Sender <sender@example.com>', subject: `Zpráva ${seq}`, body, textExtractionVersion: 2, ...o,
  };
}
