// Provenance: spike/t18/scripts/input-t18.mjs sha256 338d112a48ce9e4c5c75c8b840dcc78f1545801360c8e10d436a8daa338f40a8
//             (renderMessage)
//             spike/t22/scripts/run-t22.mjs sha256 ec320b325e1c42636e62a5641bbb50fcdb4db8e96a7728698c880d678ea1c97d
//             (userMessage('C'))
//             spike/t20/scripts/inputs-t20.mjs sha256 50d2bf0974a1faa66b5e8b362948a4870c6127b63fcb79acd865359df3e3e0e0
//             (buildUser: "# Podklady" + messages separated by a blank line)
// changes: the segmenter frame has only the sender and subject lines (PreparedMessage carries no account or time;
//          keeps the segmentation cache independent of the edition). Editor input format v1 per architecture §10.3:
//          profile moved to the system prompt, links renumbered globally, snippets of T22/C as "### #n.k" sections
//          instead of the T18 unpacked blocks (D2). Fence escaping covers runs of 4+ backticks (escape.ts).
import { formatLocal } from '../prague.ts';
import type {
  CutsCheck, EditorInput, EditorInputArgs, EditorMessageInput, FallbackReason, InputManifest, LinkEntry, PreparedMessage, Snippet,
} from '../types.ts';
import { escapeFence, singleLine } from './escape.ts';
import { LINK_EXTRACTION_VERSION } from './links.ts';
import { CONTENT_FAILED_TEXT, LEAK_TEXT } from './prepare.ts';
import { blockView, makeBlocks, type BlockSet } from './t22/blocks.ts';
import { extractCuts, validateCutsStrict } from './t22/cuts.ts';
import { envelope } from './t22/frame.ts';

export interface MessageHeader { ref: string; account?: string; receivedPrague?: string; from: string; subject: string }

// T18 renderMessage; the account and time lines are optional (absent in the segmenter frame).
export function renderHeader(h: MessageHeader): string[] {
  return [
    `## Zpráva ${h.ref}`,
    ...(h.account !== undefined ? [`- Schránka: ${singleLine(h.account)}`] : []),
    ...(h.receivedPrague !== undefined ? [`- Přijato: ${h.receivedPrague} (Europe/Prague)`] : []),
    `- Odesílatel: ${singleLine(h.from)}`,
    `- Předmět: ${singleLine(h.subject)}`,
  ];
}

export function renderMessage(h: MessageHeader, body: string): string {
  return [...renderHeader(h), '', '```text', escapeFence(body), '```'].join('\n');
}

// ── segmenter (T22/C) ──────────────────────────────────────────────────────────────────────────────────────────

// Review O1: the T22 envelope (t22/frame.ts, kept byte-faithful to the frozen T22 code) treats EVERYTHING after the
// first "Links:" + "---" pair as link table + trailer. That is a technical tail only when the pair is followed
// exclusively by footnote lines "[n] …" and blank lines up to the end of the body; a "Links:" heading in the middle
// of a newsletter would otherwise hide the rest of the content from the segmenter. The stricter rule lives here.
const PURE_LINK_TABLE = /^Links:[ \t]*\n-{3,}[ \t]*(?:\n(?:\[\d+\][ \t]+[^\n]*|[ \t]*))*$/;
export const isTechnicalTail = (tail: string): boolean => tail === '' || PURE_LINK_TABLE.test(tail);

// The segmenter sees the prepared message with its LOCAL [URLk] (independent of any edition → cacheable).
// Throws when the message is not segmentable (the editor then gets the whole body).
export function segmentationFrame(p: PreparedMessage): { text: string; headerEnd: number; blocks: BlockSet } {
  if (escapeFence(p.body) !== p.body) throw new Error('prepared body is not fence-safe');
  const text = renderMessage({ ref: '#1', from: p.from, subject: p.subject }, p.body);
  const env = envelope(text);
  const headerEnd = env[0].end;
  const fenceStart = env.at(-1)!.start;
  // Everything between the ```text line and the closing fence is the body plus the newline before the fence.
  if (text.slice(headerEnd, fenceStart) !== `${p.body}\n`) throw new Error('segmentation frame does not wrap the body');
  const bodyEnd = env.find((x) => x.kind === 'body')!.end;
  if (!isTechnicalTail(p.body.slice(Math.min(bodyEnd - headerEnd, p.body.length)))) {
    throw new Error('segmentation frame: "Links:" table inside the body, not segmentable');
  }
  return { text, headerEnd, blocks: makeBlocks(text) };
}

// Exactly the T22 user message for variant C.
export function segmenterUser(p: PreparedMessage): { user: string; blocks: number } {
  const f = segmentationFrame(p);
  return { user: `Newsletter k rozdělení. Tělo je rozdělené na ${f.blocks.blocks.length} očíslovaných bloků.\n\n${blockView(f.text, f.blocks)}\n`, blocks: f.blocks.blocks.length };
}

// Review C5: the byte-faithful T22 code puts model-provided keys/values (and placeholders) into its error texts. The
// engine keeps only internal codes with counts or validated integers; nothing the model wrote is persisted.
export function cutErrorCode(e: string): string {
  const k = /^nadbytečné klíče: (.*)$/.exec(e);
  if (k) return `extra_keys:${k[1].split(', ').length}`;
  const range = /^řez (\d+) mimo rozsah 2–(\d+)$/.exec(e);
  if (range) return `cut_out_of_range:${range[1]}/${range[2]}`;
  const order = /^řezy nejsou vzestupně \((\d+), (\d+)\)$/.exec(e);
  if (order) return `cuts_unsorted:${order[1]},${order[2]}`;
  const dup = /^duplicitní řez (\d+)$/.exec(e);
  if (dup) return `cut_duplicate:${dup[1]}`;
  const seg = /^s(\d+): \S+ není ve zdroji$/.exec(e);
  if (seg) return `link_not_in_source:s${seg[1]}`;
  if (e === 'výstup není objekt') return 'not_object';
  if (e === 'cuts není pole') return 'cuts_not_array';
  if (/^řez .* není celé číslo$/s.test(e)) return 'cut_not_integer';
  if (/^segment \d+: překryv$/.test(e)) return e.replace(/^segment (\d+): překryv$/, 'overlap:$1');
  if (/^mezera v pokrytí těla na offsetu \d+$/.test(e)) return 'gap';
  if (e === 'rekonstrukce těla ze segmentů selhala') return 'reconstruction_failed';
  return 'invalid';
}
const codes = (errors: string[]) => [...new Set(errors.map(cutErrorCode))];

// Strict validation + deterministic extraction. Snippets are UTF-16 ranges into prepared.body; their concatenation
// followed by the technical tail (the "Links:" footnote table, if any) equals prepared.body exactly.
export function checkCuts(p: PreparedMessage, output: unknown): CutsCheck {
  if (p.leak !== 'ok') return { ok: false, errors: ['obsah zprávy nelze bezpečně předat'] };
  if (!p.body.trim()) return { ok: false, errors: ['prázdné tělo'] };
  let f: ReturnType<typeof segmentationFrame>;
  try {
    f = segmentationFrame(p);
  } catch {
    return { ok: false, errors: ['tělo nelze segmentovat (tabulka odkazů uprostřed těla)'] };
  }
  const v = validateCutsStrict(output, f.blocks.blocks.length);
  if (!v.ok) return { ok: false, errors: codes(v.errors) };
  const ex = extractCuts(f.text, f.blocks, v.cuts);
  if (ex.errors.length) return { ok: false, errors: codes(ex.errors) };
  const len = p.body.length;
  const snippets: Snippet[] = ex.ranges.map((r, i) => ({
    k: i + 1, start: Math.min(r.start - f.headerEnd, len), end: Math.min(r.end - f.headerEnd, len),
  }));
  const tail = snippetTail(p.body, snippets);
  if (tail === null) return { ok: false, errors: ['úseky netvoří souvislé pokrytí těla'] };
  if (snippets.map((s) => p.body.slice(s.start, s.end)).join('') + tail !== p.body) {
    return { ok: false, errors: ['rekonstrukce těla z úseků selhala'] };
  }
  if (snippets.some((s) => s.start >= s.end)) return { ok: false, errors: ['prázdný úsek'] };
  return { ok: true, snippets };
}

// Technical tail after the last snippet, or null when the snippets are not a contiguous cover from offset 0 whose
// tail is a pure footnote link table (isTechnicalTail) or empty.
export function snippetTail(body: string, snippets: Snippet[]): string | null {
  if (!snippets.length) return null;
  let pos = 0;
  for (const [i, s] of snippets.entries()) {
    if (s.k !== i + 1 || !Number.isInteger(s.start) || !Number.isInteger(s.end) || s.start !== pos || s.end < s.start || s.end > body.length) return null;
    pos = s.end;
  }
  const tail = body.slice(pos);
  if (!isTechnicalTail(tail)) return null;
  return tail;
}

// ── editor (format v1, architecture §10.3) ─────────────────────────────────────────────────────────────────────

const plural = (n: number, one: string, few: string, many: string) => (n === 1 ? one : n >= 2 && n <= 4 ? few : many);
const listCs = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} a ${xs.at(-1)}`);
const capitalize = (s: string) => s.charAt(0).toLocaleUpperCase('cs') + s.slice(1);

// The "Kontext" paragraph (D9): built only from properties of the snapshot, never from a time window.
export function contextParagraph(a: Pick<EditorInputArgs, 'label' | 'at' | 'accounts' | 'unsyncedAccounts'>, count: number): string {
  const accounts = [...new Set(a.accounts)].sort();
  const unsynced = [...new Set(a.unsyncedAccounts)].sort();
  const msgs = count === 1 ? '1 zprávu, která dosud nebyla zahrnuta' : `${count} ${plural(count, 'zprávu', 'zprávy', 'zpráv')}, které dosud nebyly zahrnuty`;
  const boxes = accounts.length === 1 ? `ze schránky ${accounts[0]}` : `ze schránek ${listCs(accounts)}`;
  const arrival = count === 1
    ? 'Obvykle přišla od předchozího vydání, mohla však být přijata dříve a synchronizována později.'
    : 'Většina přišla od předchozího vydání, některé mohly být přijaty dříve a synchronizovány později.';
  const owner = accounts.length === 1 ? 'majitel této schránky' : 'majitel všech těchto schránek';
  let s = `${capitalize(singleLine(a.label))} vydání (${formatLocal(a.at)}, Europe/Prague) zahrnuje ${msgs} do žádného vydání, ${boxes}. ${arrival} Předchozí vydání ani starší poštu nemáš. Uživatel je jedna osoba, ${owner}; pracovní i soukromá pošta tvoří společný podklad.`;
  if (unsynced.length === 1) s += ` Schránku ${unsynced[0]} se nepodařilo synchronizovat, její nová pošta v podkladech chybí.`;
  else if (unsynced.length > 1) s += ` Schránky ${listCs(unsynced)} se nepodařilo synchronizovat, jejich nová pošta v podkladech chybí.`;
  return s;
}

export const PLACEHOLDERS = ['{{kontext}}', '{{profil}}'] as const;

export function fillSystem(template: string, kontext: string, profile: string): string {
  for (const ph of PLACEHOLDERS) if (template.split(ph).length !== 2) throw new Error(`editor template: ${ph} must occur exactly once`);
  return template.split('{{kontext}}').join(kontext).split('{{profil}}').join(profile.trim());
}

const renumber = (text: string, base: number, max: number) => text.replace(/\[URL(\d+)\]/g, (_all, k: string) => {
  const local = Number(k);
  if (local < 1 || local > max) throw new Error('integrity: link placeholder outside the local map');
  return `[URL${base + local}]`;
});

// ── links of the HTML part (korekce odkazů, input format 2) ──

const squash = (s: string) => s.toLocaleLowerCase('cs').replace(/\s+/g, ' ').trim();

// The snippet a link belongs to, when it can be told unambiguously: a text link by its [URLk] token in exactly one
// snippet, a link of the HTML part by a piece of its description found in exactly one snippet. Otherwise null (the link
// stays in the context of the whole message).
function snippetOf(body: string, snippets: Snippet[] | null, local: number | null, pieces: string[]): number | null {
  if (!snippets || snippets.length < 2) return null;
  const hits = new Set<number>();
  for (const s of snippets) {
    const text = body.slice(s.start, s.end);
    if (local !== null) {
      if (text.includes(`[URL${local}]`)) hits.add(s.k);
      continue;
    }
    const t = squash(text);
    if (pieces.some((p) => p.length >= 8 && t.includes(squash(p)))) hits.add(s.k);
  }
  return hits.size === 1 ? [...hits][0] : null;
}

interface LinkLines { lines: string[]; extra: number; entries: Array<[number, LinkEntry]> }

// Local numbers of the HTML links: a target already present in the text keeps its [URLk] and only gains the context;
// a target found only in the HTML part gets the next local number after the text links. Its href is never stored.
function htmlLinkLines(m: EditorMessageInput, snippets: Snippet[] | null, base: number): LinkLines {
  const p = m.prepared;
  const out: LinkLines = { lines: [], extra: 0, entries: [] };
  const byHref = new Map(p.links.map((l) => [l.href, l]));
  const seen = new Set<number>();
  for (const h of m.htmlLinks ?? []) {
    const text = byHref.get(h.href);
    if (text?.sensitive) continue;
    let local: number;
    if (text) {
      local = text.local;
    } else {
      out.extra++;
      local = p.links.length + out.extra;
      out.entries.push([local, { n: m.n, local, href: '', sensitive: false, id: h.id }]);
    }
    if (seen.has(local)) continue;
    seen.add(local);
    const k = snippetOf(p.body, snippets, text ? local : null, h.pieces);
    out.lines.push(`[URL${base + local}] ${h.line}${k !== null ? ` (úsek #${m.n}.${k})` : ''}`);
  }
  return out;
}

export interface FrozenEditor { template: string; profile: string; promptSha256: string; schemaSha256: string;
  profileSha256: string; segConfigSha256: string; prepVersion: number }

export function buildEditorInput(a: EditorInputArgs, fz: FrozenEditor): EditorInput {
  const msgs: EditorMessageInput[] = [...a.messages].sort((x, y) => x.n - y.n);
  msgs.forEach((m, i) => { if (m.n !== i + 1) throw new Error('integrity: message refs must be 1..N'); });
  if (!msgs.length) throw new Error('integrity: empty snapshot');

  const links: Record<string, LinkEntry> = {};
  const prepared: EditorInput['prepared'] = {};
  const refs: InputManifest['refs'] = [];
  const chunks: string[] = [];
  let base = 0;
  for (const m of msgs) {
    const p = m.prepared;
    if (p.seq !== m.raw.seq) throw new Error('integrity: prepared message does not belong to the raw message');
    const max = p.links.length;
    let placeholder: string | null = null;
    let fallback: FallbackReason | null = m.fallback;
    if (m.raw.contentStatus === 'failed') placeholder = CONTENT_FAILED_TEXT;
    else if (p.leak === 'failed') placeholder = LEAK_TEXT;
    let snippets = m.snippets;
    if (snippets && placeholder) { snippets = null; fallback = m.raw.contentStatus === 'failed' ? 'content_failed' : 'leak'; }
    if (snippets && snippetTail(p.body, snippets) === null) { snippets = null; fallback = 'stale'; }
    const html: LinkLines = placeholder ? { lines: [], extra: 0, entries: [] } : htmlLinkLines(m, snippets, base);
    for (const [local, e] of html.entries) links[`URL${base + local}`] = e;
    for (const l of p.links) {
      // Sensitive hrefs (magic links, tokens) are never clickable, so they are not persisted in the manifest either.
      links[`URL${base + l.local}`] = { n: m.n, local: l.local, href: l.sensitive ? '' : l.href, sensitive: l.sensitive };
    }
    const b0 = base;
    const from = renumber(p.from, b0, max), subject = renumber(p.subject, b0, max), body = renumber(p.body, b0, max);
    base += max + html.extra;
    prepared[m.n] = { from, subject, body };
    const linkContext = html.lines.length
      ? ['', '', `### Technický kontext zprávy #${m.n} – odkazy (není úsekem)`, '```text', escapeFence(html.lines.join('\n')), '```'].join('\n')
      : '';

    const head = {
      ref: `#${m.n}`, account: m.raw.account, receivedPrague: formatLocal(m.raw.internalDate), from, subject,
    };
    if (!snippets) {
      chunks.push(renderMessage(head, placeholder ?? body) + linkContext);
    } else {
      const K = snippets.length;
      const lines = [
        ...renderHeader({ ...head, ref: `#${m.n} (newsletter rozdělený na ${K} ${plural(K, 'úsek', 'úseky', 'úseků')})` }),
        '',
        `Tělo je předáno jako ${K} ${plural(K, 'úsek', 'úseky', 'úseků')} (${K === 1 ? `#${m.n}.1` : `#${m.n}.1 až #${m.n}.${K}`}) v původním pořadí; dohromady tvoří celé tělo.`,
      ];
      for (const s of snippets) lines.push('', `### #${m.n}.${s.k}`, '```text', escapeFence(renumber(p.body.slice(s.start, s.end), b0, max).trim()), '```');
      // Snippet ranges are in the LOCAL prepared.body; renumbering may change lengths ([URL9] → [URL10]).
      const tail = renumber(p.body.slice(snippets.at(-1)!.end), b0, max).trim();
      if (tail) lines.push('', `### Technický kontext zprávy #${m.n} (tabulka odkazů, není úsekem)`, '```text', escapeFence(tail), '```');
      chunks.push(lines.join('\n') + linkContext);
    }
    refs.push({ n: m.n, seq: m.raw.seq, account: m.raw.account, gmailId: m.raw.gmailId, internalDate: m.raw.internalDate,
      from, subject, contentStatus: m.raw.contentStatus, snippets: snippets ? snippets.map((s) => ({ k: s.k, start: s.start, end: s.end })) : null, fallback });
  }

  const N = msgs.length;
  const user = [`# Podklady: ${N} ${plural(N, 'zpráva', 'zprávy', 'zpráv')}`, '', ...chunks.flatMap((c) => [c, ''])].join('\n');
  const system = fillSystem(fz.template, contextParagraph(a, N), fz.profile);
  const manifest: InputManifest = {
    formatVersion: 2, linkVersion: LINK_EXTRACTION_VERSION, prepVersion: fz.prepVersion, promptSha256: fz.promptSha256, schemaSha256: fz.schemaSha256,
    profileSha256: fz.profileSha256, segConfigSha256: fz.segConfigSha256, refs, links,
  };
  const estTokens = Math.ceil((Buffer.byteLength(system, 'utf8') + Buffer.byteLength(user, 'utf8')) / 2);
  return { system, user, manifest, prepared, estTokens };
}
