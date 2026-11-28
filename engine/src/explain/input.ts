import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { FrozenOrModel } from '../config.ts';
import type { PreparedArtifact } from '../edition/freeze.ts';
import { parseSourceRef } from '../edition/assemble.ts';
import { expectedProvider } from '../models/policy.ts';
import type { ExplanationKind, OrRequestBody, TextPipeline, TextSeg, ViewItem } from '../types.ts';

// Model input of V0.2 "Vysvětli" (zadání §4): the term or the reader's question, the item's title, summary and detail,
// and its source texts as the editor received them (the build's prepared artifact: already through TextPipeline, URLs
// masked, codes redacted). Links never reach the model, not even masked identifiers: every [URLn] becomes [URL], every
// link segment of the item text becomes [URL]. The reader's own question goes through TextPipeline.prepare as well.

export const EXPLAIN_PROMPT_FILE = 'explain.system.v2.md';
export const EXPLAIN_PROMPT_VERSION = 'explain.system.v2';
export const EXPLAIN_SYSTEM_PROMPT = readFileSync(new URL(`./${EXPLAIN_PROMPT_FILE}`, import.meta.url), 'utf8');
export const EXPLAIN_PROMPT_SHA256 = createHash('sha256').update(EXPLAIN_SYSTEM_PROMPT).digest('hex');

export const EXPLAIN_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'needs_current_info'],
  properties: { answer: { type: 'string' }, needs_current_info: { type: 'boolean' } },
});

export const MAX_QUESTION = 1_000;
export const MAX_EXCERPT = 12_000;
export const MAX_SOURCES_TEXT = 40_000;

const LINK_MARKER = /\[URL[1-9][0-9]*\]/g;
const plain = (segs: TextSeg[]): string => segs.map((s) => (s.t === 'text' ? s.v : '[URL]')).join('');
const unfence = (s: string): string => s.replace(/```/g, "'''");
const senderName = (from: string): string => from.replace(/\s*<[^>]*>\s*/g, ' ').replace(/"/g, '').trim();
const fmtDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// Collapsed whitespace, lower case: "the same" term or question.
export const subjectKey = (s: string): string => s.replace(/\s+/g, ' ').trim().toLocaleLowerCase('cs');

// The reader's question through TextPipeline (URL substitution, secret redaction, normalization, leak check), with the
// local [URLk] identifiers replaced by [URL]. null = it cannot be passed on safely (nothing is sent).
export function prepareQuestion(pipeline: Pick<TextPipeline, 'prepare'>, question: string): string | null {
  const p = pipeline.prepare({ seq: 0, account: '', gmailId: '', internalDate: 0, contentStatus: 'ok', from: '', subject: '',
    body: question, textExtractionVersion: 2 }, { isAuth: false });
  if (p.leak !== 'ok') return null;
  const text = p.body.replace(LINK_MARKER, '[URL]').replace(/\s+/g, ' ').trim();
  return text || null;
}

export interface ExplainInputArgs { item: ViewItem; prepared: PreparedArtifact | null; kind: ExplanationKind; subject: string }

export function explainUser(a: ExplainInputArgs): { user: string; sources: number } {
  const { item } = a;
  const out: string[] = ['# Redakční položka', '', `Titulek: ${unfence(plain(item.title))}`, '', `Shrnutí: ${unfence(plain(item.summary))}`];
  const detail = unfence(plain(item.detail)).trim();
  if (detail) out.push('', `Detail: ${detail}`);

  // Sources: a newsletter segment (#40.8) wins over the whole message (#40), as in the item itself.
  const segmented = new Set(item.sources.filter((s) => s.k !== null).map((s) => s.n));
  const used = item.sources.filter((s) => s.k !== null || !segmented.has(s.n));
  let budget = MAX_SOURCES_TEXT;
  let sources = 0;
  const parts: string[] = [];
  for (const s of used) {
    const p = a.prepared?.[String(s.n)];
    const ref = parseSourceRef(s.ref);
    if (!p || !ref || budget <= 0) continue;
    let text = p.body;
    if (ref.k !== null) {
      const snip = p.snippets?.find((x) => x.k === ref.k);
      if (!snip) continue;
      text = text.slice(snip.start, snip.end);
    }
    const cap = Math.min(MAX_EXCERPT, budget);
    if (text.length > cap) text = `${text.slice(0, cap)}\n[… zkráceno]`;
    budget -= text.length;
    const kind = ref.k !== null ? `úsek ${ref.k} newsletteru` : 'celá zpráva';
    const head = `${senderName(p.from || s.from)} – ${p.subject} (${fmtDate(s.receivedAt)}, ${kind})`.replace(LINK_MARKER, '[URL]');
    parts.push('', `## ${head}`, '', '```text', unfence(text.replace(LINK_MARKER, '[URL]')), '```');
    sources++;
  }
  out.push('', '# Zdrojový text z pošty');
  if (sources === 0) out.push('', '(zdrojový text není k dispozici)');
  else out.push(...parts);

  out.push('', '# Požadavek čtenáře', '');
  out.push(a.kind === 'term' ? `Vysvětli pojem: „${a.subject}“` : `Otázka čtenáře: ${a.subject}`);
  return { user: out.join('\n'), sources };
}

export function explainBody(user: string, m: FrozenOrModel): OrRequestBody {
  return {
    model: m.model,
    max_tokens: m.maxTokens,
    stream: true,
    reasoning: { effort: m.reasoningEffort },
    provider: expectedProvider(m),
    response_format: { type: 'json_schema', json_schema: { name: 'explanation', strict: true, schema: EXPLAIN_SCHEMA } },
    usage: { include: true },
    messages: [{ role: 'system', content: EXPLAIN_SYSTEM_PROMPT }, { role: 'user', content: user }],
  };
}
