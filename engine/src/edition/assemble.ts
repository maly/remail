import type {
  EditionOutputV2, EditionView, InputManifest, LinkEntry, Ms, OutputItem, SectionKey, TextSeg, ViewItem, ViewLink, ViewSource,
} from '../types.ts';

// Deterministic assembler (architecture §10.5): validated editor output + frozen manifest + build meta → EditionView.
// It restores URLs only from the local manifest and only for safe targets, and makes no editorial decision:
// nothing is dropped, reordered or merged. Old versions stay registered for replay.

// 2 (korekce odkazů): a link whose target is stored only as an HMAC (HTML part) is marked `resolve`; item links carry
// the source message `n`. 3 (V0.2 "Vysvětli"): items carry `terms`, the editor's terms to explain (cleaned, see
// viewTerms). Older versions stay registered: replay of an edition uses the version it was published with.
export const ASSEMBLER_VERSION = 3;
export const MAX_TERMS = 5;
export const MAX_TERM_LENGTH = 80;

export const SECTION_KEYS: readonly SectionKey[] = ['stalo_se', 'potrebuje', 'zajimave', 'dalsi'];
export const SECTION_TITLES: Readonly<Record<SectionKey, string>> = Object.freeze({
  stalo_se: 'Co se stalo a měl bych o tom vědět?',
  potrebuje: 'Co ode mě někdo potřebuje?',
  zajimave: 'Co by mě mohlo zajímat?',
  dalsi: 'Co dalšího přišlo?',
});

export interface AssembleMeta {
  buildId: number; publishedAt: Ms; label: string; trigger: 'scheduled' | 'adhoc'; messageCount: number;
  accounts: string[]; incompleteAccounts: Array<{ account: string; reason: string }>; unavailableCount: number;
}

export type Assembler = (output: EditionOutputV2, manifest: InputManifest, meta: AssembleMeta) => EditionView;

export const LINK_TOKEN = /\[URL([1-9][0-9]*)\]/g;
export const SOURCE_REF = /^#([1-9][0-9]*)(?:\.([1-9][0-9]*))?$/;

// Control characters, whitespace and line separators (code points, so no literal control chars in the source).
function hasUnsafeChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

// Clickable only: http(s), no credentials, no control characters or whitespace, not sensitive, from the manifest.
export function safeHref(href: string | null | undefined, sensitive = false): string | null {
  if (sensitive || typeof href !== 'string' || href === '' || href.length > 8192) return null;
  if (hasUnsafeChar(href)) return null;
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username !== '' || u.password !== '') return null;
  return u.href;
}

export const gmailUrl = (account: string, gmailId: string): string =>
  `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${encodeURIComponent(gmailId)}`;

// A link stored only as an HMAC of its target can be opened on request (verified against the original message).
export const resolvable = (e: LinkEntry): boolean => !e.sensitive && !e.href && typeof e.id === 'string' && e.id !== '';

// Text with global [URLn] tokens → segments. Unknown tokens (cannot pass validation) stay plain text.
// `withResolve` (assembler ≥ 2 and every read query) marks links whose target is resolved on request.
export function toSegs(text: string, links: InputManifest['links'], withResolve = true): TextSeg[] {
  const out: TextSeg[] = [];
  let pos = 0;
  for (const m of text.matchAll(LINK_TOKEN)) {
    const key = `URL${m[1]}`;
    const entry = links[key];
    if (!entry) continue;
    if (m.index > pos) out.push({ t: 'text', v: text.slice(pos, m.index) });
    const seg: TextSeg = { t: 'link', ref: key, label: '', href: safeHref(entry.href, entry.sensitive) };
    if (withResolve && resolvable(entry)) seg.resolve = true;
    out.push(seg);
    pos = m.index + m[0].length;
  }
  if (pos < text.length) out.push({ t: 'text', v: text.slice(pos) });
  return out;
}

export function parseSourceRef(ref: string): { n: number; k: number | null } | null {
  const m = SOURCE_REF.exec(ref);
  return m ? { n: Number(m[1]), k: m[2] === undefined ? null : Number(m[2]) } : null;
}

export function viewSource(ref: string, manifest: InputManifest): ViewSource {
  const p = parseSourceRef(ref);
  const r = p ? manifest.refs.find((x) => x.n === p.n) : undefined;
  if (!p || !r) throw new Error(`assembler: unknown source ${ref}`);
  return {
    ref, n: r.n, k: p.k, account: r.account, gmailId: r.gmailId, receivedAt: r.internalDate, from: r.from, subject: r.subject,
    gmailUrl: gmailUrl(r.account, r.gmailId),
  };
}

// Terms of an item as the reader sees them: trimmed, inner whitespace collapsed; empty, overlong, link-bearing ([URLn]) and
// duplicate (case-insensitive) terms are left out, at most MAX_TERMS in the editor's order. Missing `terms` → [].
// These are hints for an on-demand feature, not editorial content: cleaning them changes nothing of the item itself.
export function viewTerms(terms: unknown): string[] {
  if (!Array.isArray(terms)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of terms) {
    if (typeof t !== 'string') continue;
    const v = t.replace(/\s+/g, ' ').trim();
    if (!v || v.length > MAX_TERM_LENGTH || /\[URL[0-9]*\]/.test(v) || hasControl(v)) continue;
    const key = v.toLocaleLowerCase('cs');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
    if (out.length === MAX_TERMS) break;
  }
  return out;
}

function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

function item(key: SectionKey, i: number, it: OutputItem, manifest: InputManifest, v: number): ViewItem {
  const v2 = v >= 2;
  const view: ViewItem = {
    id: `${key}.${i}`,
    section: key,
    title: toSegs(it.title, manifest.links, v2),
    summary: toSegs(it.summary, manifest.links, v2),
    detail: toSegs(it.detail, manifest.links, v2),
    sources: it.sources.map((s) => viewSource(s, manifest)),
    links: it.links.map((l) => {
      const m = /^\[(URL[1-9][0-9]*)\]$/.exec(l.ref);
      const e = m ? manifest.links[m[1]] : undefined;
      const out: ViewLink = { label: l.label, ref: l.ref, href: e ? safeHref(e.href, e.sensitive) : null };
      if (v2 && e) {
        out.n = e.n;
        if (resolvable(e)) out.resolve = true;
      }
      return out;
    }),
  };
  if (v >= 3) view.terms = viewTerms(it.terms);
  return view;
}

const assembleWith = (v: number): Assembler => (output, manifest, meta) => ({
  buildId: meta.buildId,
  assemblerVersion: v,
  publishedAt: meta.publishedAt,
  label: meta.label,
  trigger: meta.trigger,
  messageCount: meta.messageCount,
  accounts: [...meta.accounts],
  incompleteAccounts: meta.incompleteAccounts.map((a) => ({ ...a })),
  unavailableCount: meta.unavailableCount,
  sections: SECTION_KEYS.map((key) => ({
    key,
    title: SECTION_TITLES[key],
    items: output.rubriky[key].map((it, i) => item(key, i, it, manifest, v)),
  })),
});

export const ASSEMBLERS: Readonly<Record<number, Assembler>> = Object.freeze({ 1: assembleWith(1), 2: assembleWith(2), 3: assembleWith(3) });

// Which items cite each source message (#n, including its snippets #n.k), in item order.
export function citedBy(view: EditionView): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const s of view.sections) {
    for (const it of s.items) {
      for (const src of it.sources) {
        const list = out.get(src.n) ?? [];
        if (!list.includes(it.id)) list.push(it.id);
        out.set(src.n, list);
      }
    }
  }
  return out;
}
