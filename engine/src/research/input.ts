import type { TextSeg, ViewItem } from '../types.ts';
import type { PreparedArtifact } from '../edition/freeze.ts';
import { parseSourceRef } from '../edition/assemble.ts';
import { assertClean, sanitizeUrl, scrubText } from './sanitize.ts';

// Input of the research agent for one editorial item (zadání §4, taken over from experiments/zjisti-vic/extract.mjs):
//   - title, summary and detail of the item (the detail may carry the profile notes the editor wrote into it; the full
//     profile is never sent),
//   - its source messages or newsletter segments as the editor received them (prepared artifact of the build: already
//     masked by TextPipeline, authentication codes redacted), a segment winning over the whole message,
//   - the content URLs the editor attached to the item, each through sanitizeUrl; every other link in the excerpts is a
//     neutral placeholder,
//   - sender display names without addresses. Never: account, sender address, Gmail id, links into Gmail.
// Everything is scrubbed (greetings, e-mail addresses, private terms) and the final prompt must pass assertClean.

export const MAX_EXCERPT = 12_000;
const LINK_MARKER = /\[\[?(URL[1-9][0-9]*)\]\]?/g;

export interface ResearchSourceInput { ref: string; n: number; k: number | null; from: string; subject: string; receivedAt: number }
export interface ResearchInputArgs {
  item: ViewItem;
  prepared: PreparedArtifact;
  // Target of a link of the item whose href is not stored (HTML part): resolved from the original on demand.
  resolveHref(key: string): Promise<string | null>;
  terms: readonly string[];
  forbidden: readonly string[];            // accounts and Gmail ids of the item's sources
}

export interface ResearchInput {
  prompt: string;
  links: Array<{ label: string; url: string }>;
  droppedLinks: Array<{ label: string; reason: string }>;
  sources: number;
}

const plain = (segs: TextSeg[]): string => segs.map((s) => (s.t === 'text' ? s.v : s.label)).join('');
const senderName = (from: string): string => from.replace(/\s*<[^>]*>\s*/g, ' ').replace(/"/g, '').trim();
const fmtDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// The links the editor attached to the item: item.links plus links inside its title, summary and detail.
function itemLinkRefs(item: ViewItem): Array<{ key: string; label: string; href: string | null; resolve: boolean }> {
  const out = new Map<string, { key: string; label: string; href: string | null; resolve: boolean }>();
  for (const l of item.links) {
    const key = /^\[?(URL[1-9][0-9]*)\]?$/.exec(l.ref)?.[1];
    if (key && !out.has(key)) out.set(key, { key, label: l.label, href: l.href, resolve: l.resolve === true });
  }
  for (const segs of [item.title, item.summary, item.detail]) {
    for (const s of segs) {
      if (s.t === 'link' && !out.has(s.ref)) out.set(s.ref, { key: s.ref, label: s.label, href: s.href, resolve: s.resolve === true });
    }
  }
  return [...out.values()];
}

export async function buildResearchInput(a: ResearchInputArgs): Promise<ResearchInput> {
  const { item, terms } = a;
  const links: ResearchInput['links'] = [];
  const droppedLinks: ResearchInput['droppedLinks'] = [];
  const allowed = new Map<string, string>();                 // URLn → sanitized url
  for (const l of itemLinkRefs(item)) {
    const label = scrubText(l.label || l.key, terms);
    const href = l.href ?? (l.resolve ? await a.resolveHref(l.key) : null);
    if (!href) {
      droppedLinks.push({ label, reason: 'unavailable' });
      continue;
    }
    const s = sanitizeUrl(href);
    if (s.ok) {
      allowed.set(l.key, s.url);
      if (!links.some((x) => x.url === s.url)) links.push({ label, url: s.url });
    } else {
      droppedLinks.push({ label, reason: s.reason });
    }
  }

  // Sources: a segment (#40.8) wins over the whole message of the same newsletter (#40).
  const segmented = new Set(item.sources.filter((s) => s.k !== null).map((s) => s.n));
  const used = item.sources.filter((s) => s.k !== null || !segmented.has(s.n));
  const excerpts: Array<{ head: string; text: string }> = [];
  for (const s of used) {
    const p = a.prepared[String(s.n)];
    const ref = parseSourceRef(s.ref);
    if (!p || !ref) continue;
    let text = p.body;
    if (ref.k !== null) {
      const snip = p.snippets?.find((x) => x.k === ref.k);
      if (!snip) continue;
      text = text.slice(snip.start, snip.end);
    }
    if (text.length > MAX_EXCERPT) text = `${text.slice(0, MAX_EXCERPT)}\n[… zkráceno]`;
    // Scrubbed while links are still markers, so sanitized URLs stay intact.
    text = scrubText(text, terms).replace(LINK_MARKER, (_m, key: string) => (allowed.has(key) ? `<${allowed.get(key)}>` : '[odkaz]'));
    const kind = ref.k !== null ? `úsek ${ref.k} newsletteru` : 'celá zpráva';
    const subject = p.subject.replace(LINK_MARKER, '[odkaz]');
    excerpts.push({
      head: `${scrubText(senderName(p.from || s.from), terms)} – ${scrubText(subject, terms)} (${fmtDate(s.receivedAt)}, ${kind})`,
      text,
    });
  }

  const out: string[] = [];
  out.push('# Redakční položka k rešerši', '', `**Titulek:** ${scrubText(plain(item.title), terms)}`, '',
    `**Shrnutí redakce:** ${scrubText(plain(item.summary), terms)}`);
  const detail = scrubText(plain(item.detail), terms).trim();
  if (detail) out.push('', `**Detail redakce:** ${detail}`);
  out.push('', '## Odkazy z položky');
  if (links.length === 0) out.push('- (žádný veřejný odkaz)');
  for (const l of links) out.push(`- ${l.label}: <${l.url}>`);
  for (const d of droppedLinks) out.push(`- ${d.label}: odkaz vyřazen (sledovací, osobní nebo nedostupná URL) – dohledej veřejný zdroj sám`);
  out.push('', '## Zdrojový text z newsletteru (kontext)',
    'Text je převzatý z e-mailu, odkazy jsou nahrazené (`[odkaz]` = neveřejný nebo sledovací odkaz). Slouží jen jako kontext; pracuj s veřejnými zdroji.');
  for (const e of excerpts) out.push('', `### ${e.head}`, '', '```text', e.text.replace(/```/g, "'''"), '```');
  out.push('', 'Proveď rešerši tématu této položky podle instrukcí.');
  const prompt = out.join('\n');
  assertClean(prompt, terms, a.forbidden);
  return { prompt, links, droppedLinks, sources: excerpts.length };
}

// A follow-up question of the reader (suggested by the agent or typed): scrubbed like everything else.
export const MAX_QUESTION = 2_000;
export function followupPrompt(question: string, terms: readonly string[], forbidden: readonly string[]): string {
  const prompt = `Navazující dotaz uživatele: ${scrubText(question, terms)}`;
  assertClean(prompt, terms, forbidden);
  return prompt;
}
