import { Ajv, type ValidateFunction } from 'ajv';
import type { EditionOutputV2, InputManifest, OutputItem, SectionKey } from '../types.ts';
import { LINK_TOKEN, SECTION_KEYS, parseSourceRef } from './assemble.ts';

// Strict validation of the editor output (architecture §10.5). It never changes the output. Error messages are
// technical (paths, refs, tokens) and never quote model text, which is derived from mail.
//
// 1. stop_reason ∈ {stop, end_turn}; parseable JSON (the runner already enforces both, re-checked here);
// 2. JSON schema v3 (ajv, strict), except that an item may omit `terms` (V0.2 "Vysvětli": outputs of the v2 schema, e.g.
//    a diagnostic rerun of an older build, stay valid; the strict schema sent to the model still requires the field);
// 3. per item: non-empty title and summary; unique sources; #n in the snapshot; #n.k only for a segmented message
//    with 1 ≤ k ≤ K; every [URLm] in links and texts exists in the manifest and belongs to one of the item's sources.
//    "Belongs" is per MESSAGE (architecture §10.5: "its n belongs to the item's sources"): for a #n.k citation the
//    message envelope and its link table are context of every snippet (T22 cuts keep footnote links in a table outside
//    the slices), so any [URLm] of message n is allowed. Restricting to snippet k would need the cut/footnote mapping
//    of the text pipeline and is deliberately not done in 0.1 (review O5).
// Schema errors name only known schema keywords and JSON paths whose segments are array indexes or property names
// of the frozen schema; any other segment (a model-invented key, which can quote mail) becomes "<extra>".
// Diagnostics (never blocking): uncited messages and snippets, item counts per section.

export const OK_STOP = new Set(['stop', 'end_turn']);

export interface Diagnostics {
  sections: Record<SectionKey, number>;
  items: number;
  uncitedMessages: string[];          // "#n" of messages cited neither as #n nor via any #n.k
  uncitedSnippets: string[];          // "#n.k" cited neither directly nor through the whole message #n
  citedMessages: number;
}

export type ValidationResult =
  | { ok: true; output: EditionOutputV2; errors: []; diagnostics: Diagnostics }
  | { ok: false; reason: 'truncated' | 'invalid_output'; errors: string[]; diagnostics: Diagnostics | null };

const MAX_ERRORS = 50;

export function createValidator(schema: Record<string, unknown>): (raw: unknown, manifest: InputManifest,
  stopReason: string | null) => ValidationResult {
  const ajv = new Ajv({ allErrors: true, strict: false });
  const check: ValidateFunction = ajv.compile(optionalTerms(schema));
  const known = schemaPropertyNames(schema);
  return (raw, manifest, stopReason) => validateOutput(check, known, raw, manifest, stopReason);
}

// A copy of the schema in which `terms` is not required anywhere (the frozen schema object itself is never changed).
export function optionalTerms<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map((s) => optionalTerms(s)) as T;
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    out[k] = k === 'required' && Array.isArray(v) ? v.filter((x) => x !== 'terms') : optionalTerms(v);
  }
  return out as T;
}

function schemaPropertyNames(schema: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) for (const s of schema) schemaPropertyNames(s, out);
  else if (schema && typeof schema === 'object') {
    for (const [k, v] of Object.entries(schema)) {
      if (k === 'properties' && v && typeof v === 'object') for (const name of Object.keys(v)) out.add(name);
      schemaPropertyNames(v, out);
    }
  }
  return out;
}

// JSON pointer of an ajv error with unknown segments replaced.
export function safePath(instancePath: string, known: Set<string>): string {
  if (!instancePath) return '/';
  return instancePath.split('/').slice(1)
    .map((seg) => (/^(0|[1-9][0-9]{0,5})$/.test(seg) || known.has(seg) ? seg : '<extra>'))
    .map((seg) => `/${seg}`).join('');
}

const SAFE_KEYWORD = /^[A-Za-z$]{1,40}$/;

function validateOutput(check: ValidateFunction, known: Set<string>, raw: unknown, manifest: InputManifest,
  stopReason: string | null): ValidationResult {
  if (!stopReason || !OK_STOP.has(stopReason)) {
    const sr = stopReason && /^[a-z_]{1,30}$/.test(stopReason) ? stopReason : stopReason ? '<other>' : 'missing';
    return { ok: false, reason: 'truncated', errors: [`stop_reason ${sr}`], diagnostics: null };
  }
  let output: unknown = raw;
  if (typeof raw === 'string') {
    try {
      output = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'invalid_output', errors: ['output is not JSON'], diagnostics: null };
    }
  }
  if (!check(output)) {
    // Never the name of an additional property or any other params/data value: they come from the model.
    const errors = (check.errors ?? []).slice(0, MAX_ERRORS)
      .map((e) => `schema ${safePath(e.instancePath, known)} ${SAFE_KEYWORD.test(e.keyword) ? e.keyword : '<keyword>'}`);
    return { ok: false, reason: 'invalid_output', errors: errors.length ? errors : ['schema'], diagnostics: null };
  }
  const out = output as EditionOutputV2;
  const refs = new Map(manifest.refs.map((r) => [r.n, r]));
  const errors: string[] = [];
  const add = (e: string) => { if (errors.length < MAX_ERRORS) errors.push(e); };

  for (const key of SECTION_KEYS) {
    out.rubriky[key].forEach((it: OutputItem, i: number) => {
      const at = `${key}[${i}]`;
      if (!it.title.trim()) add(`${at}.title empty`);
      if (!it.summary.trim()) add(`${at}.summary empty`);
      const seen = new Set<string>();
      const ns = new Set<number>();
      for (const s of it.sources) {
        if (seen.has(s)) add(`${at}.sources duplicate ${s}`);
        seen.add(s);
        const p = parseSourceRef(s);
        const r = p ? refs.get(p.n) : undefined;
        if (!p || !r) { add(`${at}.sources ${s} not in snapshot`); continue; }
        if (p.k !== null) {
          const K = r.snippets?.length ?? 0;
          if (!r.snippets) { add(`${at}.sources ${s}: message #${p.n} is not segmented`); continue; }
          if (p.k < 1 || p.k > K) { add(`${at}.sources ${s} outside 1..${K}`); continue; }
        }
        ns.add(p.n);
      }
      const tokens: Array<[string, string]> = [];
      for (const [field, text] of [['title', it.title], ['summary', it.summary], ['detail', it.detail]] as const) {
        for (const m of text.matchAll(LINK_TOKEN)) tokens.push([field, m[0]]);
        // Malformed look-alikes ([URL0], [URL07]) are not tokens of ours: reject instead of rendering them as text.
        for (const m of text.matchAll(/\[URL[0-9]*\]/g)) if (!/^\[URL[1-9][0-9]*\]$/.test(m[0])) add(`${at}.${field} malformed ${m[0]}`);
      }
      it.links.forEach((l, j) => {
        tokens.push([`links[${j}].ref`, l.ref]);
        for (const m of l.label.matchAll(LINK_TOKEN)) tokens.push([`links[${j}].label`, m[0]]);
      });
      for (const [field, tok] of tokens) {
        const m = /^\[(URL[1-9][0-9]*)\]$/.exec(tok);
        const e = m ? manifest.links[m[1]] : undefined;
        if (!e) { add(`${at}.${field} unknown ${tok.slice(0, 20)}`); continue; }
        if (!ns.has(e.n)) add(`${at}.${field} ${tok} belongs to #${e.n}, not to the item's sources`);
      }
    });
  }
  if (errors.length) return { ok: false, reason: 'invalid_output', errors, diagnostics: diagnostics(out, manifest) };
  return { ok: true, output: out, errors: [], diagnostics: diagnostics(out, manifest) };
}

export function diagnostics(out: EditionOutputV2, manifest: InputManifest): Diagnostics {
  const cited = new Set<string>();
  const sections = {} as Record<SectionKey, number>;
  let items = 0;
  for (const key of SECTION_KEYS) {
    const list = Array.isArray(out?.rubriky?.[key]) ? out.rubriky[key] : [];
    sections[key] = list.length;
    items += list.length;
    for (const it of list) for (const s of it.sources ?? []) cited.add(s);
  }
  const uncitedMessages: string[] = [];
  const uncitedSnippets: string[] = [];
  let citedMessages = 0;
  for (const r of manifest.refs) {
    const whole = cited.has(`#${r.n}`);
    const parts = (r.snippets ?? []).map((s) => `#${r.n}.${s.k}`);
    const anyPart = parts.some((p) => cited.has(p));
    if (whole || anyPart) citedMessages++;
    else uncitedMessages.push(`#${r.n}`);
    if (!whole) for (const p of parts) if (!cited.has(p)) uncitedSnippets.push(p);
  }
  return { sections, items, uncitedMessages, uncitedSnippets, citedMessages };
}
