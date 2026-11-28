import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { FrozenOrModel } from '../config.ts';
import { citedBy, parseSourceRef, SECTION_TITLES } from '../edition/assemble.ts';
import { getBuild, labelOf, type BuildRow, type PreparedArtifact } from '../edition/freeze.ts';
import type { ReadableArtifacts } from '../edition/publish.ts';
import { readBuildManifest, readBuildView, readPrepared } from '../edition/queries.ts';
import { prepareQuestion } from '../explain/input.ts';
import { expectedProvider } from '../models/policy.ts';
import { formatLocal } from '../prague.ts';
import type {
  Db, EditionView, FeedbackType, InputManifest, OrRequestBody, PolicyDoc, PolicyVersionRef, TextPipeline, TextSeg, ViewItem,
} from '../types.ts';
import { diffText } from './diff.ts';
import { buildVersions, versionRow, type VersionRow } from './store.ts';

// Input of the analyst (V0.2 "Kalibrace redakce", návrh §5): the active profile and prompt in full, every feedback with
// its edition, the versions the edition was built with, the item and its sources as the editor received them (the
// build's prepared artifact: already through TextPipeline, URLs masked, codes redacted), for 'missing' also the whole
// input material of the edition (senders and subjects of its messages, its published items), line diffs between the
// edition's versions and the active ones, and earlier rejected proposals of the same feedback.
// Never a link target, never a [URLn] identifier (always [URL]), never an account or a message id. The reader's comment
// goes through TextPipeline like a question of "Vysvětli".

export const CALIBRATE_PROMPT_FILE = 'calibrate.system.v1.md';
export const CALIBRATE_PROMPT_VERSION = 'calibrate.system.v1';
export const CALIBRATE_SYSTEM_PROMPT = readFileSync(new URL(`./${CALIBRATE_PROMPT_FILE}`, import.meta.url), 'utf8');
export const CALIBRATE_PROMPT_SHA256 = createHash('sha256').update(CALIBRATE_SYSTEM_PROMPT).digest('hex');

export const CONCLUSIONS = ['profile', 'prompt', 'both', 'no_change'] as const;

export const CALIBRATE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'feedback', 'proposals'],
  properties: {
    summary: { type: 'string' },
    feedback: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['feedback_id', 'conclusion', 'reason'],
        properties: {
          feedback_id: { type: 'integer' },
          conclusion: { type: 'string', enum: [...CONCLUSIONS] },
          reason: { type: 'string' },
        },
      },
    },
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'title', 'rationale', 'feedback_ids', 'original', 'proposed', 'expected_benefit', 'risks'],
        properties: {
          target: { type: 'string', enum: ['profile', 'prompt'] },
          title: { type: 'string' },
          rationale: { type: 'string' },
          feedback_ids: { type: 'array', items: { type: 'integer' } },
          original: { type: 'string' },
          proposed: { type: 'string' },
          expected_benefit: { type: 'string' },
          risks: { type: 'string' },
        },
      },
    },
  },
});

export const MAX_SOURCE = 8_000;
export const MAX_SOURCES_TEXT = 200_000;
export const MAX_MATERIAL_MESSAGES = 400;

export const FEEDBACK_TYPE_TEXT: Readonly<Record<FeedbackType, string>> = Object.freeze({
  missing: 'Chybí – uživatel ve vydání postrádá sdělení z této zprávy nebo úseku (redaktor ho nevybral, nebo ho podal tak, že zaniklo).',
  underrated: 'Podhodnoceno – položka dostala menší váhu, horší rubriku nebo méně prostoru, než si podle uživatele zaslouží.',
  overrated: 'Nadhodnoceno – položka dostala větší váhu, lepší rubriku nebo více prostoru, než si podle uživatele zaslouží (případně do vydání vůbec nepatřila).',
  factual_error: 'Věcná chyba – položka podle uživatele obsahuje chybnou, zkreslenou nebo zavádějící informaci.',
});

const LINK_MARKER = /\[URL[1-9][0-9]*\]/g;
const DOC_FENCE = '````';
const plain = (segs: TextSeg[]): string => segs.map((s) => (s.t === 'text' ? s.v : '[URL]')).join('');
const unfence = (s: string): string => s.replace(/```/g, "'''");
const masked = (s: string): string => s.replace(LINK_MARKER, '[URL]');
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
export const senderName = (from: string): string => from.replace(/\s*<[^>]*>\s*/g, ' ').replace(/"/g, '').trim();
const docName = (doc: PolicyDoc): string => (doc === 'prompt' ? 'Redakční prompt' : 'Uživatelský profil');

export interface ActiveDocs { prompt: VersionRow; profile: VersionRow }

interface Edition { b: BuildRow; view: EditionView | null; prepared: PreparedArtifact | null; manifest: InputManifest | null;
  versions: { prompt: PolicyVersionRef | null; profile: PolicyVersionRef | null } }

export interface FeedbackRow { id: number; build_id: number; type: FeedbackType; item_id: string | null; source_ref: string | null;
  comment: string | null; created_at: number }

export interface AnalystInputDeps { db: Db; artifacts: ReadableArtifacts; pipeline: Pick<TextPipeline, 'prepare'> }

export interface AnalystInput { user: string; feedbackIds: number[]; sources: number; truncated: boolean }

const tryRead = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;                             // artifact gone (retention) or unreadable: the analysis goes on without it
  }
};

export function analystInput(d: AnalystInputDeps, rows: FeedbackRow[], active: ActiveDocs): AnalystInput {
  const editions = new Map<number, Edition>();
  const edition = (id: number): Edition | null => {
    if (editions.has(id)) return editions.get(id)!;
    const b = getBuild(d.db, id);
    if (!b) return null;
    const e: Edition = {
      b,
      view: b.view_sha256 ? tryRead(() => readBuildView(d.artifacts, b)) : null,
      prepared: tryRead(() => readPrepared(d.artifacts, b)),
      manifest: b.input_sha256 ? tryRead(() => readBuildManifest(d.artifacts, b)) : null,
      versions: buildVersions(d.db, d.artifacts, b),
    };
    editions.set(id, e);
    return e;
  };

  let budget = MAX_SOURCES_TEXT;
  let sources = 0;
  let truncated = false;
  // One source text (a whole message or a newsletter segment), masked, within the per-source and total limits.
  const sourceBlock = (e: Edition, n: number, k: number | null, note: string): string[] => {
    const p = e.prepared?.[String(n)];
    const ref = e.manifest?.refs.find((r) => r.n === n);
    const from = senderName(p?.from ?? ref?.from ?? '');
    const subject = oneLine(masked(p?.subject ?? ref?.subject ?? ''));
    const kind = k !== null ? `úsek ${k} newsletteru` : 'celá zpráva';
    const date = ref ? formatLocal(ref.internalDate) : '';
    const head = `#### ${masked(from)} – ${subject}${date ? ` (${date}, ${kind})` : ` (${kind})`}${note}`;
    if (!p) return [head, '', '(zdrojový text není k dispozici)'];
    let text = p.body;
    if (k !== null) {
      const s = p.snippets?.find((x) => x.k === k);
      if (!s) return [head, '', '(úsek není k dispozici)'];
      text = text.slice(s.start, s.end);
    }
    text = masked(text).trim();
    if (budget <= 0) {
      truncated = true;
      return [head, '', '(text vynechán – vyčerpán limit délky vstupu)'];
    }
    const cap = Math.min(MAX_SOURCE, budget);
    if (text.length > cap) {
      text = `${text.slice(0, cap)}\n[… zkráceno]`;
      truncated = true;
    }
    budget -= text.length;
    sources++;
    return [head, '', '```text', unfence(text), '```'];
  };

  const versionLine = (doc: PolicyDoc, v: PolicyVersionRef | null): string => {
    const a = active[doc];
    if (!v) return `${docName(doc)}: verze neznámá`;
    return `${docName(doc)}: ${v.label}${v.id === a.id ? ' (= aktuální verze)' : ` (liší se od aktuální ${a.label})`}`;
  };

  const out: string[] = [
    '# Aktuální redakční politika',
    '',
    `## Uživatelský profil – aktuální verze ${active.profile.label}`,
    '',
    `${DOC_FENCE}text`, active.profile.text.replace(/\n+$/, ''), DOC_FENCE,
    '',
    `## Redakční prompt – aktuální verze ${active.prompt.label}`,
    '',
    'Značky {{kontext}} a {{profil}} jsou technické zástupné značky: engine za ně při sestavení vydání dosadí kontext vydání a uživatelský profil. Musí v promptu zůstat přesně jednou a beze změny; návrh je nesmí přidat, odebrat ani změnit.',
    '',
    `${DOC_FENCE}text`, active.prompt.text.replace(/\n+$/, ''), DOC_FENCE,
    '',
    `# Zpětná vazba k vyhodnocení (${rows.length})`,
  ];

  const pairs = new Map<string, { doc: PolicyDoc; from: number }>();
  for (const f of rows) {
    const e = edition(f.build_id);
    out.push('', `## Zpětná vazba #${f.id}`, '');
    out.push(`- Typ: ${FEEDBACK_TYPE_TEXT[f.type]}`);
    if (e) {
      const when = e.b.published_at !== null ? ` ${formatLocal(e.b.published_at)}` : '';
      out.push(`- Vydání: ${labelOf(e.b.trigger, e.b.slot_utc)} vydání${when}`);
      out.push(`- Verze použité při vzniku vydání: ${versionLine('profile', e.versions.profile)}; ${versionLine('prompt', e.versions.prompt)}`);
      for (const doc of ['profile', 'prompt'] as const) {
        const v = e.versions[doc];
        if (v && v.id !== active[doc].id) pairs.set(`${doc}:${v.id}`, { doc, from: v.id });
      }
    }
    let comment = '(bez komentáře)';
    if (f.comment) comment = prepareQuestion(d.pipeline, f.comment) ?? '(komentář nelze bezpečně předat)';
    out.push(`- Komentář uživatele: ${comment}`);
    if (!e) {
      out.push('', '(vydání není k dispozici)');
      continue;
    }

    if (f.type !== 'missing') {
      const item = e.view?.sections.flatMap((s) => s.items).find((it) => it.id === f.item_id) ?? null;
      if (!item) {
        out.push('', '(hodnocená položka není k dispozici)');
        continue;
      }
      out.push(...itemBlock(d.db, e.b.id, item));
      // A newsletter segment (#40.8) wins over the whole message (#40), as in the item itself.
      const segmented = new Set(item.sources.filter((s) => s.k !== null).map((s) => s.n));
      const used = item.sources.filter((s) => s.k !== null || !segmented.has(s.n));
      out.push('', '### Zdroje položky (jak je dostal redaktor)');
      if (!used.length) out.push('', '(položka nemá zdroje)');
      for (const s of used) out.push('', ...sourceBlock(e, s.n, s.k, ''));
      continue;
    }

    // 'missing': the source the reader misses and the input material of the whole edition.
    const ref = f.source_ref ? parseSourceRef(f.source_ref) : null;
    out.push('', '### Zdroj, ze kterého podle uživatele ve vydání něco chybí');
    if (!ref) out.push('', '(zdroj není k dispozici)');
    else {
      const citing = e.view ? (citedBy(e.view).get(ref.n) ?? []) : [];
      const titles = citing.map((id) => e.view!.sections.flatMap((s) => s.items).find((it) => it.id === id))
        .filter((it): it is ViewItem => !!it).map((it) => `„${oneLine(plain(it.title))}“ (${SECTION_TITLES[it.section]})`);
      out.push('', titles.length ? `Zpráva je ve vydání citována položkami: ${titles.join('; ')}.` : 'Žádná publikovaná položka tuto zprávu necituje.');
      out.push('', ...sourceBlock(e, ref.n, ref.k, ''));
    }
    out.push('', '### Vstupní materiál vydání');
    const refs = e.manifest?.refs ?? [];
    out.push('', `Zprávy ve vydání (${refs.length}):`);
    for (const r of refs.slice(0, MAX_MATERIAL_MESSAGES)) {
      const p = e.prepared?.[String(r.n)];
      const seg = r.snippets?.length ? ` (newsletter rozdělený na ${r.snippets.length} úseků)` : '';
      out.push(`- #${r.n} ${masked(senderName(p?.from ?? r.from))} – ${oneLine(masked(p?.subject ?? r.subject))}${seg}`);
    }
    if (refs.length > MAX_MATERIAL_MESSAGES) out.push(`- … a dalších ${refs.length - MAX_MATERIAL_MESSAGES} zpráv`);
    const items = e.view?.sections.flatMap((s) => s.items) ?? [];
    out.push('', `Publikované položky vydání (${items.length}):`);
    for (const it of items) out.push(`- [${SECTION_TITLES[it.section]}] ${oneLine(plain(it.title))}`);
  }

  out.push('', '# Změny mezi verzemi použitými ve vydáních a aktuálními verzemi');
  if (!pairs.size) out.push('', 'Všechna hodnocená vydání vznikla s aktuálními verzemi profilu i promptu.');
  for (const { doc, from } of pairs.values()) {
    const old = versionRow(d.db, from);
    if (!old) continue;
    const diff = diffText(old.text, active[doc].text);
    out.push('', `## ${docName(doc)}: ${old.label} → ${active[doc].label}`, '');
    out.push(diff ? `${DOC_FENCE}diff\n${diff}\n${DOC_FENCE}` : '(texty jsou shodné)');
  }

  const ids = rows.map((r) => r.id);
  const rejected = ids.length ? d.db.all<{ id: number; doc: PolicyDoc; title: string; original: string; proposed: string;
    edited: string | null; reject_reason: string | null; fids: string }>(
    `SELECT p.id, p.doc, p.title, p.original, p.proposed, p.edited, p.reject_reason,
            (SELECT group_concat(feedback_id) FROM calibration_proposal_feedback WHERE proposal_id = p.id) AS fids
       FROM calibration_proposals p
      WHERE p.status = 'rejected' AND p.id IN (SELECT proposal_id FROM calibration_proposal_feedback
                                                WHERE feedback_id IN (${ids.map(() => '?').join(',')}))
      ORDER BY p.id`, ...ids) : [];
  out.push('', '# Dříve zamítnuté návrhy k této zpětné vazbě');
  if (!rejected.length) out.push('', '(žádné)');
  else out.push('', 'Uživatel tyto návrhy zamítl. Nepředkládej je znovu ve stejném ani jen formálně upraveném znění.');
  for (const p of rejected) {
    out.push('', `## Zamítnutý návrh: ${oneLine(p.title)} (${docName(p.doc)}; zpětná vazba ${p.fids.split(',').map((x) => `#${x}`).join(', ')})`);
    out.push('', 'Původní znění:', `${DOC_FENCE}text`, p.original, DOC_FENCE);
    out.push('', 'Navržené znění:', `${DOC_FENCE}text`, p.edited ?? p.proposed, DOC_FENCE);
    out.push('', `Důvod zamítnutí: ${p.reject_reason ? oneLine(p.reject_reason) : '(neuveden)'}`);
  }

  out.push('', '# Úkol', '',
    `Vyhodnoť každou výše uvedenou zpětnou vazbu (${ids.map((x) => `#${x}`).join(', ')}) právě jednou a navrhni případné změny podle systémového zadání.`);
  return { user: out.join('\n'), feedbackIds: ids, sources, truncated };
}

function itemBlock(db: Db, buildId: number, item: ViewItem): string[] {
  const no = db.get<{ no: number }>('SELECT no FROM item_numbers WHERE build_id = ? AND item_id = ?', buildId, item.id)?.no;
  const out = ['', `### Hodnocená položka${no !== undefined ? ` #${no}` : ''} (rubrika: ${SECTION_TITLES[item.section]})`, '',
    `Titulek: ${unfence(oneLine(plain(item.title)))}`, '', `Shrnutí: ${unfence(plain(item.summary)).trim()}`];
  const detail = unfence(plain(item.detail)).trim();
  if (detail) out.push('', `Detail: ${detail}`);
  return out;
}

export function calibrateBody(user: string, m: FrozenOrModel): OrRequestBody {
  return {
    model: m.model,
    max_tokens: m.maxTokens,
    stream: true,
    reasoning: { effort: m.reasoningEffort },
    provider: expectedProvider(m),
    response_format: { type: 'json_schema', json_schema: { name: 'calibration', strict: true, schema: CALIBRATE_SCHEMA } },
    usage: { include: true },
    messages: [{ role: 'system', content: CALIBRATE_SYSTEM_PROMPT }, { role: 'user', content: user }],
  };
}
