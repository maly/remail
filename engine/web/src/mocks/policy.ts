// Stateful mock of the "Kalibrace redakce" service (V0.2) for `npm run dev:mock` and the UI tests. Invented content only.
// It mirrors the rules of the design doc (.devdoc/ReMail_V0.2_Kalibrace_redakce_navrh.md §4 and §6): computed feedback
// states, accept / edit / reject / rebase, all-or-nothing apply with problems, revert as a new version.
import type {
  ApplyProblem, ApplyResultDto, CalibrationConclusion, CalibrationFeedbackDto, CalibrationProposalDto, CalibrationRunDto,
  FeedbackState, FeedbackType, PolicyDoc, PolicyOrigin, PolicyOverviewDto, PolicyVersionDto, PolicyVersionRef, PolicyVersionTextDto,
  ProposalStatus,
} from '../../../src/types.ts';

const H = 3600_000;
const D = 24 * H;

export class MockPolicyError extends Error {
  readonly status: number;
  readonly code: 'busy' | 'not_found' | 'bad_request' | 'conflict';
  constructor(status: number, code: MockPolicyError['code'], message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface Version { id: number; doc: PolicyDoc; label: string; text: string; parentId: number | null; origin: PolicyOrigin;
  frozenFile: string | null; revertOf: number | null; createdAt: number; proposalIds: number[] }
interface Feedback { id: number; editionId: number; editionLabel: string; publishedAt: number; type: FeedbackType; comment: string | null;
  createdAt: number; itemId: string | null; itemNo: number | null; itemTitle: string | null; sourceRef: string | null;
  sourceSubject: string | null; promptVersionId: number; profileVersionId: number }
interface Verdict { runId: number; feedbackId: number; conclusion: CalibrationConclusion; reason: string; confirmedAt: number | null; dismissed: boolean }
interface Proposal { id: number; runId: number; doc: PolicyDoc; baseVersionId: number; title: string; rationale: string; feedbackIds: number[];
  original: string; proposed: string; edited: string | null; benefit: string; risks: string; status: ProposalStatus; createdAt: number;
  decidedAt: number | null; rejectReason: string | null; appliedVersionId: number | null }
interface Run { id: number; status: CalibrationRunDto['status']; error: string | null; summary: string | null; createdAt: number;
  finishedAt: number | null; promptVersionId: number; profileVersionId: number; feedbackIds: number[];
  discarded: Array<{ title: string; reason: string }>; model: string | null; costUsd: number | null; latencyMs: number | null;
  inputTokens: number | null; outputTokens: number | null }

export const PROFILE_V4 = `# Profil čtenáře

## Kdo jsem
Vedu malou webovou agenturu a jsem pokladník spolku. Doma řeším běžnou správu domácnosti.

## Co pro mě má vysokou prioritu
- Faktury, platby a termíny splatnosti (agentura i spolek).
- Požadavky konkrétních lidí, kteří ode mě něco potřebují.
- Výpadky služeb a oznámení obce, která mění můj den.

## Co mě zajímá
- Bezpečnost domácích sítí a zálohování.
- Kulturní akce v okolí, hlavně knihovna a čtení.

## Co mě nezajímá
- Slevové akce e-shopů a reklamní newslettery.
- Obecné novinky ze světa techniky bez praktického dopadu.

## Jak chci číst
Stručně, česky, s jasným uvedením, kdo co a do kdy potřebuje.
`;
const PROFILE_V5 = PROFILE_V4.replace('- Kulturní akce v okolí, hlavně knihovna a čtení.', '- Kulturní akce v okolí, hlavně knihovna, čtení a akce pro děti.');

const PROMPT_V4 = `Jsi osobní redaktor příchozí pošty. Z podkladů sestavíš vydání se čtyřmi rubrikami.

## Rubriky
1. Co se stalo a měl bych o tom vědět?
2. Co ode mě někdo potřebuje?
3. Co by mě mohlo zajímat?
4. Co dalšího přišlo?

## Pravidla výběru
- Každá položka musí vycházet z konkrétních zpráv a uvádět je ve zdrojích.
- Požadavky lidí mají přednost před hromadnou poštou.
- Newslettery rozděl na jednotlivá sdělení a vyber jen ta relevantní.
- Reklamní sdělení zařaď do rubriky „Co dalšího přišlo?“, pokud vůbec.

## Styl
- Titulek je věcný, bez senzace.
- Shrnutí má nejvýš dvě věty; detail doplní kontext.
- Nic si nedomýšlej; když údaj chybí, napiš, že chybí.

## Kontext vydání
{{kontext}}

## Profil čtenáře
{{profil}}
`;
const PROMPT_V5 = PROMPT_V4
  .replace('- Požadavky lidí mají přednost před hromadnou poštou.\n',
    '- Požadavky lidí mají přednost před hromadnou poštou.\n- Termín (datum, hodina) uveď už ve shrnutí, ne až v detailu.\n')
  .replace('detail doplní kontext.', 'detail doplní kontext a souvislosti.');

/** Deterministic 64-hex stand-in for SHA-256 (the mock needs no crypto). */
function fakeSha(text: string): string {
  let out = '';
  for (let k = 0; k < 8; k++) {
    let h = 0x811c9dc5 ^ k;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}

const count = (hay: string, needle: string) => {
  if (!needle) return 0;
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) n++;
  return n;
};

export function createPolicyMock(now: () => number = Date.now) {
  const t0 = now();
  const versions: Version[] = [
    { id: 1, doc: 'prompt', label: 'editor.system.v4', text: PROMPT_V4, parentId: null, origin: 'frozen', frozenFile: 'editor.system.v4.md', revertOf: null, createdAt: t0 - 12 * D, proposalIds: [] },
    { id: 2, doc: 'prompt', label: 'editor.system.v5', text: PROMPT_V5, parentId: 1, origin: 'frozen', frozenFile: 'editor.system.v5.md', revertOf: null, createdAt: t0 - 12 * D, proposalIds: [] },
    { id: 3, doc: 'profile', label: 'profile-V4', text: PROFILE_V4, parentId: null, origin: 'frozen', frozenFile: 'profile-V4.md', revertOf: null, createdAt: t0 - 12 * D, proposalIds: [] },
    { id: 4, doc: 'profile', label: 'profile-V5', text: PROFILE_V5, parentId: 3, origin: 'approved', frozenFile: null, revertOf: null, createdAt: t0 - 2 * H, proposalIds: [1] },
  ];
  const fb = (o: Partial<Feedback> & Pick<Feedback, 'id' | 'type'>): Feedback => ({
    editionId: 40, editionLabel: 'ranní', publishedAt: t0 - 2 * D, comment: null, createdAt: t0 - 2 * D + 3 * H, itemId: null, itemNo: null,
    itemTitle: null, sourceRef: null, sourceSubject: null, promptVersionId: 2, profileVersionId: 3, ...o });
  const feedback: Feedback[] = [
    fb({ id: 19, type: 'missing', editionId: 46, editionLabel: 'odpolední', publishedAt: t0 - 5 * H, createdAt: t0 - 3 * H, sourceRef: '#5',
      sourceSubject: 'Zpravodaj: listopad', comment: 'Webinář o zálohování mě zajímal, ve vydání nebyl.', profileVersionId: 4 }),
    fb({ id: 18, type: 'overrated', editionId: 46, editionLabel: 'odpolední', publishedAt: t0 - 5 * H, createdAt: t0 - 4 * H, itemId: 'zajimave.1',
      itemNo: 412, itemTitle: 'Black Friday: až 50 % na vybrané zboží', comment: null, profileVersionId: 4 }),
    fb({ id: 14, type: 'factual_error', itemId: 'stalo_se.0', itemNo: 377, itemTitle: 'Voda v Lipové nepoteče celý den',
      comment: 'Nepoteče jen od 8 do 14 hodin, ne celý den.' }),
    fb({ id: 13, type: 'overrated', itemId: 'zajimave.2', itemNo: 380, itemTitle: 'Kurzy programování se slevou',
      comment: 'Inzerce ze zpravodaje nemá být mezi zajímavostmi.' }),
    fb({ id: 12, type: 'missing', sourceRef: '#4', sourceSubject: 'Podzimní čtení a burza knih', comment: 'Akce knihovny chyběla, přitom ji mám v profilu.' }),
    fb({ id: 11, type: 'underrated', itemId: 'dalsi.0', itemNo: 383, itemTitle: 'Nový standard pro chytré zásuvky',
      comment: 'Chytré zásuvky doma mám, chci o tom vědět víc.' }),
    fb({ id: 17, type: 'missing', editionId: 31, editionLabel: 'odpolední', publishedAt: t0 - 6 * D, createdAt: t0 - 6 * D + H, sourceRef: '#2',
      sourceSubject: 'Novinky z knihovny', comment: null, promptVersionId: 1 }),
    fb({ id: 16, type: 'overrated', editionId: 31, editionLabel: 'odpolední', publishedAt: t0 - 6 * D, createdAt: t0 - 6 * D + H, itemId: 'zajimave.0',
      itemNo: 301, itemTitle: 'Pozvánka na vánoční trhy', comment: 'Jednou za čas to nevadí.', promptVersionId: 1 }),
    fb({ id: 15, type: 'underrated', editionId: 31, editionLabel: 'odpolední', publishedAt: t0 - 6 * D, createdAt: t0 - 6 * D + H, itemId: 'dalsi.2',
      itemNo: 305, itemTitle: 'Divadelní představení pro děti v knihovně', comment: 'Akce pro děti mě zajímají.', promptVersionId: 1 }),
  ];
  const runs: Run[] = [
    { id: 3, status: 'ok', error: null, summary: 'Dva podněty vedou ke zpřesnění práce s newslettery v promptu, jeden ke zpřesnění profilu u technických novinek. Faktická chyba u výpadku vody je ojedinělá; prompt už zakazuje domýšlení.',
      createdAt: t0 - 26 * H, finishedAt: t0 - 26 * H + 212_000, promptVersionId: 2, profileVersionId: 3, feedbackIds: [11, 12, 13, 14],
      discarded: [{ title: 'Zkrátit shrnutí na jednu větu', reason: 'Původní text se v základní verzi nenachází právě jednou.' }],
      model: 'deepseek/deepseek-v3.2', costUsd: 0.0412, latencyMs: 212_000, inputTokens: 48_211, outputTokens: 6_904 },
    { id: 2, status: 'failed', error: 'invalid_output', summary: null, createdAt: t0 - 3 * D, finishedAt: t0 - 3 * D + 95_000,
      promptVersionId: 2, profileVersionId: 3, feedbackIds: [11, 12], discarded: [], model: 'deepseek/deepseek-v3.2', costUsd: 0.0187,
      latencyMs: 95_000, inputTokens: 31_020, outputTokens: 2_311 },
    { id: 1, status: 'ok', error: null, summary: 'Čtenář opakovaně oceňuje akce pro děti; profil je zmiňuje jen nepřímo. Návrh zkrátit titulky má riziko ztráty kontextu.',
      createdAt: t0 - 5 * D, finishedAt: t0 - 5 * D + 180_000, promptVersionId: 1, profileVersionId: 3, feedbackIds: [15, 16, 17],
      discarded: [], model: 'deepseek/deepseek-v3.2', costUsd: 0.0351, latencyMs: 180_000, inputTokens: 40_877, outputTokens: 5_120 },
  ];
  const verdicts: Verdict[] = [
    { runId: 1, feedbackId: 15, conclusion: 'profile', reason: 'Zájem o akce pro děti je opakovaný a profil ho výslovně neuvádí.', confirmedAt: null, dismissed: false },
    { runId: 1, feedbackId: 16, conclusion: 'no_change', reason: 'Ojedinělý případ; čtenář sám uvádí, že to nevadí.', confirmedAt: t0 - 4 * D, dismissed: false },
    { runId: 1, feedbackId: 17, conclusion: 'prompt', reason: 'Krátké a výstižné titulky by usnadnily orientaci ve vydání.', confirmedAt: null, dismissed: false },
    { runId: 3, feedbackId: 11, conclusion: 'profile', reason: 'Profil technické novinky odmítá plošně, ale čtenář má zařízení, kterých se změna týká.', confirmedAt: null, dismissed: false },
    { runId: 3, feedbackId: 12, conclusion: 'prompt', reason: 'Redaktor vynechal relevantní sdělení z méně důležitého newsletteru.', confirmedAt: null, dismissed: false },
    { runId: 3, feedbackId: 13, conclusion: 'both', reason: 'Inzerce ze zpravodaje se dostala mezi zajímavosti; prompt i profil to připouští.', confirmedAt: null, dismissed: false },
    { runId: 3, feedbackId: 14, conclusion: 'no_change', reason: 'Ojedinělá chyba; prompt už zakazuje domýšlení a správný údaj byl ve zdroji.', confirmedAt: null, dismissed: false },
  ];
  const proposals: Proposal[] = [
    { id: 5, runId: 3, doc: 'prompt', baseVersionId: 2, title: 'Reklamu ze zpravodajů vynechat', feedbackIds: [13],
      rationale: 'Inzerce uvnitř zpravodaje se dostala mezi zajímavosti. Pravidlo pro reklamní sdělení dnes připouští jejich zařazení.',
      original: '- Newslettery rozděl na jednotlivá sdělení a vyber jen ta relevantní.\n- Reklamní sdělení zařaď do rubriky „Co dalšího přišlo?“, pokud vůbec.',
      proposed: '- Newslettery rozděl na jednotlivá sdělení a vyber jen ta relevantní.\n- Reklamní sdělení vynech, pokud se netýkají věci, kterou čtenář právě řeší.',
      edited: null, benefit: 'Méně reklamy ve vydání.', risks: 'Může vypadnout sleva na věc, kterou čtenář plánuje koupit.', status: 'pending',
      createdAt: t0 - 26 * H, decidedAt: null, rejectReason: null, appliedVersionId: null },
    { id: 3, runId: 3, doc: 'profile', baseVersionId: 3, title: 'Výjimka pro standardy chytré domácnosti', feedbackIds: [11, 13],
      rationale: 'Čtenář odmítá obecné technické novinky, ale změny standardů zařízení, která používá, ho zajímají.',
      original: '- Obecné novinky ze světa techniky bez praktického dopadu.',
      proposed: '- Obecné novinky ze světa techniky bez praktického dopadu; výjimkou jsou změny standardů zařízení, která doma používám.',
      edited: null, benefit: 'Relevantní technické změny se dostanou do rubriky „Co by mě mohlo zajímat?“.', risks: 'Výjimka může propustit i marketingové zprávy výrobců.',
      status: 'accepted', createdAt: t0 - 26 * H, decidedAt: null, rejectReason: null, appliedVersionId: null },
    { id: 2, runId: 3, doc: 'prompt', baseVersionId: 2, title: 'Nevynechávat akce s termínem z newsletterů', feedbackIds: [12, 13],
      rationale: 'Akce knihovny s konkrétním termínem chyběla, protože byla v méně důležitém newsletteru.',
      original: '- Newslettery rozděl na jednotlivá sdělení a vyber jen ta relevantní.',
      proposed: '- Newslettery rozděl na jednotlivá sdělení a vyber jen ta relevantní; sdělení s termínem akce, která odpovídá zájmům čtenáře, nevynechávej ani z méně důležitého newsletteru.',
      edited: null, benefit: 'Akce z profilu se ve vydání neztratí.', risks: 'Vydání může být delší, pokud přijde hodně pozvánek.', status: 'pending',
      createdAt: t0 - 26 * H, decidedAt: null, rejectReason: null, appliedVersionId: null },
    { id: 4, runId: 1, doc: 'prompt', baseVersionId: 1, title: 'Kratší titulky', feedbackIds: [17],
      rationale: 'Kratší titulky by zrychlily přehled vydání.', original: '- Titulek je věcný, bez senzace.',
      proposed: '- Titulek je věcný, bez senzace, nejvýš šest slov.', edited: null, benefit: 'Rychlejší orientace.',
      risks: 'Titulky mohou ztratit důležitý kontext.', status: 'rejected', createdAt: t0 - 5 * D, decidedAt: t0 - 4 * D,
      rejectReason: 'Krátké titulky ztrácí kontext, raději delší a přesné.', appliedVersionId: null },
    { id: 1, runId: 1, doc: 'profile', baseVersionId: 3, title: 'Akce pro děti mezi zájmy', feedbackIds: [15],
      rationale: 'Čtenář opakovaně oceňuje akce pro děti; profil je neuvádí.',
      original: '- Kulturní akce v okolí, hlavně knihovna a čtení.', proposed: '- Kulturní akce v okolí, hlavně knihovna, čtení a akce pro děti.',
      edited: null, benefit: 'Dětské akce se objeví ve vydání.', risks: 'Více pozvánek.', status: 'applied', createdAt: t0 - 5 * D,
      decidedAt: t0 - 2 * H, rejectReason: null, appliedVersionId: 4 },
  ];
  let analyzing: Run | null = null;

  const active = (doc: PolicyDoc) => versions.filter((v) => v.doc === doc).reduce((a, v) => (v.id > a.id ? v : a));
  const ref = (v: Version): PolicyVersionRef => ({ id: v.id, doc: v.doc, label: v.label });
  const byId = (id: number) => versions.find((v) => v.id === id);
  const versionDto = (v: Version): PolicyVersionDto => ({ ...ref(v), sha256: fakeSha(v.text), parentId: v.parentId, origin: v.origin,
    frozenFile: v.frozenFile, revertOf: v.revertOf, createdAt: v.createdAt, active: active(v.doc).id === v.id, revertable: active(v.doc).id !== v.id, proposalIds: [...v.proposalIds],
    feedbackIds: [...new Set(v.proposalIds.flatMap((p) => proposals.find((x) => x.id === p)?.feedbackIds ?? []))].sort((a, b) => a - b) });
  const textDto = (v: Version): PolicyVersionTextDto => ({ ...versionDto(v), text: v.text });

  const validVerdict = (feedbackId: number) => {
    const okRuns = new Set(runs.filter((r) => r.status === 'ok').map((r) => r.id));
    return verdicts.filter((v) => v.feedbackId === feedbackId && !v.dismissed && okRuns.has(v.runId)).sort((a, b) => b.runId - a.runId)[0] ?? null;
  };
  const proposalsOf = (feedbackId: number) => proposals.filter((p) => p.feedbackIds.includes(feedbackId));
  const stateOf = (f: Feedback): FeedbackState => {
    const v = validVerdict(f.id);
    const ps = proposalsOf(f.id);
    if ((v?.conclusion === 'no_change' && v.confirmedAt !== null) || (ps.length > 0 && ps.every((p) => p.status === 'applied' || p.status === 'rejected'))) return 'closed';
    return v ? 'analyzed' : 'unanalyzed';
  };
  const analyzable = () => feedback.filter((f) => {
    const s = stateOf(f);
    if (s === 'unanalyzed') return true;
    if (s === 'closed') return false;
    const v = validVerdict(f.id)!;
    return !proposalsOf(f.id).some((p) => p.status === 'pending' || p.status === 'accepted') && !(v.conclusion === 'no_change' && v.confirmedAt === null);
  });
  const feedbackDto = (f: Feedback): CalibrationFeedbackDto => {
    const v = validVerdict(f.id);
    return { id: f.id, editionId: f.editionId, editionLabel: f.editionLabel, publishedAt: f.publishedAt, type: f.type, comment: f.comment,
      createdAt: f.createdAt, itemId: f.itemId, itemNo: f.itemNo, itemTitle: f.itemTitle, sourceRef: f.sourceRef, sourceSubject: f.sourceSubject,
      promptVersion: ref(byId(f.promptVersionId)!), profileVersion: ref(byId(f.profileVersionId)!), state: stateOf(f),
      verdict: v ? { runId: v.runId, conclusion: v.conclusion, reason: v.reason, confirmedAt: v.confirmedAt } : null,
      proposalIds: proposalsOf(f.id).map((p) => p.id) };
  };
  const proposalDto = (p: Proposal): CalibrationProposalDto => ({ id: p.id, runId: p.runId, doc: p.doc, baseVersion: ref(byId(p.baseVersionId)!),
    title: p.title, rationale: p.rationale, feedbackIds: [...p.feedbackIds], original: p.original, proposed: p.proposed, edited: p.edited,
    benefit: p.benefit, risks: p.risks, status: p.status, stale: p.baseVersionId !== active(p.doc).id, createdAt: p.createdAt,
    decidedAt: p.decidedAt, rejectReason: p.rejectReason, appliedVersionId: p.appliedVersionId });
  const runDto = (r: Run): CalibrationRunDto => ({ id: r.id, status: r.status, error: r.error, summary: r.summary, createdAt: r.createdAt,
    finishedAt: r.finishedAt, analystPrompt: 'calibrate.system.v1', promptVersion: ref(byId(r.promptVersionId)!),
    profileVersion: ref(byId(r.profileVersionId)!), feedbackIds: [...r.feedbackIds],
    proposalIds: proposals.filter((p) => p.runId === r.id).map((p) => p.id), discarded: r.discarded, model: r.model, costUsd: r.costUsd,
    latencyMs: r.latencyMs, inputTokens: r.inputTokens, outputTokens: r.outputTokens });

  const proposal = (id: number) => {
    const p = proposals.find((x) => x.id === id);
    if (!p) throw new MockPolicyError(404, 'not_found', 'proposal not found');
    return p;
  };
  const open = (id: number) => {
    const p = proposal(id);
    if (p.status !== 'pending' && p.status !== 'accepted') throw new MockPolicyError(409, 'conflict', 'proposal already decided');
    return p;
  };
  const fbById = (id: number) => {
    const f = feedback.find((x) => x.id === id);
    if (!f) throw new MockPolicyError(404, 'not_found', 'feedback not found');
    return f;
  };
  const placeholdersOk = (text: string) => count(text, '{{kontext}}') === 1 && count(text, '{{profil}}') === 1;
  const nextLabel = (doc: PolicyDoc) => {
    const nums = versions.filter((v) => v.doc === doc).map((v) => Number(/(\d+)$/.exec(v.label)?.[1] ?? 0));
    const n = Math.max(...nums) + 1;
    return doc === 'prompt' ? `editor.system.v${n}` : `profile-V${n}`;
  };
  const addVersion = (doc: PolicyDoc, text: string, origin: PolicyOrigin, o: { revertOf?: number; proposalIds?: number[] } = {}) => {
    const v: Version = { id: Math.max(...versions.map((x) => x.id)) + 1, doc, label: nextLabel(doc), text, parentId: active(doc).id, origin,
      frozenFile: null, revertOf: o.revertOf ?? null, createdAt: now(), proposalIds: o.proposalIds ?? [] };
    versions.push(v);
    return v;
  };

  const service = {
    overview(): PolicyOverviewDto {
      const newest = <T extends { id: number }>(a: T[]) => [...a].sort((x, y) => y.id - x.id);
      return {
        active: { prompt: textDto(active('prompt')), profile: textDto(active('profile')) },
        versions: [...versions].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id).map(versionDto),
        feedback: [...feedback].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id).map(feedbackDto),
        proposals: newest(proposals).map(proposalDto),
        runs: newest(runs).map(runDto),
        analyzing: analyzing !== null,
        analyzable: analyzable().length,
      };
    },
    version(id: number): PolicyVersionTextDto {
      const v = byId(id);
      if (!v) throw new MockPolicyError(404, 'not_found', 'version not found');
      return textDto(v);
    },
    analyze(): { runId: number } {
      if (analyzing) throw new MockPolicyError(409, 'busy', 'an analysis is running');
      const input = analyzable();
      if (input.length === 0) throw new MockPolicyError(400, 'bad_request', 'nothing to analyze');
      const r: Run = { id: Math.max(...runs.map((x) => x.id)) + 1, status: 'running', error: null, summary: null, createdAt: now(), finishedAt: null,
        promptVersionId: active('prompt').id, profileVersionId: active('profile').id, feedbackIds: input.map((f) => f.id), discarded: [],
        model: null, costUsd: null, latencyMs: null, inputTokens: null, outputTokens: null };
      runs.push(r);
      analyzing = r;
      return { runId: r.id };
    },
    /** Finishes the running analysis (the dev server calls it after a delay, tests directly). */
    finishAnalysis(): void {
      const r = analyzing;
      if (!r) return;
      analyzing = null;
      Object.assign(r, { status: 'ok', finishedAt: now(), summary: 'Nadhodnocená reklama je ojedinělá a pokrývá ji nerozhodnutý návrh #5. Chybějící webinář ukazuje na zájem o zálohování, který profil uvádí jen obecně.',
        model: 'deepseek/deepseek-v3.2', costUsd: 0.0228, latencyMs: now() - r.createdAt, inputTokens: 29_340, outputTokens: 3_870 });
      const profile = active('profile');
      for (const id of r.feedbackIds) {
        const f = fbById(id);
        const toProfile = f.type === 'missing';
        verdicts.push({ runId: r.id, feedbackId: id, conclusion: toProfile ? 'profile' : 'no_change', confirmedAt: null, dismissed: false,
          reason: toProfile ? 'Zájem o zálohování je v profilu jen obecně; konkrétní akce k tématu vypadávají.' : 'Ojedinělý případ, řeší ho nerozhodnutý návrh #5.' });
      }
      const missing = r.feedbackIds.filter((id) => fbById(id).type === 'missing');
      if (missing.length > 0) {
        proposals.push({ id: Math.max(...proposals.map((p) => p.id)) + 1, runId: r.id, doc: 'profile', baseVersionId: profile.id,
          title: 'Zálohování včetně akcí k tématu', feedbackIds: missing, rationale: 'Webinář o zálohování vypadl, protože profil zmiňuje jen téma, ne akce k němu.',
          original: '- Bezpečnost domácích sítí a zálohování.', proposed: '- Bezpečnost domácích sítí a zálohování, včetně webinářů a kurzů k těmto tématům.',
          edited: null, benefit: 'Vzdělávací akce k tématům z profilu se dostanou do vydání.', risks: 'Může přibýt placených kurzů.', status: 'pending',
          createdAt: now(), decidedAt: null, rejectReason: null, appliedVersionId: null });
      } else r.discarded = [{ title: 'Nepouštět reklamu do zajímavostí', reason: 'Shoduje se se zamítnutým návrhem stejného feedbacku.' }];
    },
    accept(id: number) { const p = open(id); p.status = 'accepted'; return proposalDto(p); },
    unaccept(id: number) { const p = open(id); p.status = 'pending'; return proposalDto(p); },
    edit(id: number, text: string) {
      const p = open(id);
      if (!text.trim() || text === p.original) throw new MockPolicyError(400, 'bad_request', 'empty or unchanged text');
      p.edited = text === p.proposed ? null : text;
      return proposalDto(p);
    },
    reject(id: number, reason?: string) {
      const p = open(id);
      Object.assign(p, { status: 'rejected', rejectReason: reason?.trim() || null, decidedAt: now() });
      return proposalDto(p);
    },
    rebase(id: number) {
      const p = open(id);
      const a = active(p.doc);
      if (count(a.text, p.original) !== 1) throw new MockPolicyError(409, 'conflict', 'original not found exactly once in the active version');
      p.baseVersionId = a.id;
      return proposalDto(p);
    },
    apply(ids: number[]): ApplyResultDto {
      const problems: ApplyProblem[] = [];
      const ps = ids.map(proposal);
      const spans: Array<{ p: Proposal; start: number; end: number }> = [];
      for (const p of ps) {
        const a = active(p.doc);
        if (p.status !== 'accepted') { problems.push({ proposalId: p.id, reason: 'not_accepted' }); continue; }
        if (p.baseVersionId !== a.id) { problems.push({ proposalId: p.id, reason: 'stale' }); continue; }
        if (count(a.text, p.original) !== 1) { problems.push({ proposalId: p.id, reason: 'not_found_in_base' }); continue; }
        const start = a.text.indexOf(p.original);
        const end = start + p.original.length;
        const hit = spans.find((s) => s.p.doc === p.doc && start <= s.end && s.start <= end);
        if (hit) { problems.push({ proposalId: p.id, reason: 'conflict', withId: hit.p.id }); continue; }
        spans.push({ p, start, end });
      }
      const texts = new Map<PolicyDoc, string>();
      if (problems.length === 0) {
        for (const doc of ['prompt', 'profile'] as const) {
          const mine = spans.filter((s) => s.p.doc === doc).sort((x, y) => y.start - x.start);
          if (mine.length === 0) continue;
          let text = active(doc).text;
          for (const s of mine) text = text.slice(0, s.start) + (s.p.edited ?? s.p.proposed) + text.slice(s.end);
          if (doc === 'prompt' && !placeholdersOk(text)) for (const s of mine) problems.push({ proposalId: s.p.id, reason: 'placeholders' });
          if (text === active(doc).text) for (const s of mine) problems.push({ proposalId: s.p.id, reason: 'no_change' });
          texts.set(doc, text);
        }
      }
      if (problems.length > 0) return { applied: false, problems };
      const out: PolicyVersionDto[] = [];
      for (const [doc, text] of texts) {
        const mine = spans.filter((s) => s.p.doc === doc).map((s) => s.p);
        const v = addVersion(doc, text, 'approved', { proposalIds: mine.map((p) => p.id) });
        for (const p of mine) Object.assign(p, { status: 'applied', appliedVersionId: v.id, decidedAt: now() });
        out.push(versionDto(v));
      }
      return { applied: true, versions: out };
    },
    confirmNoChange(feedbackId: number) {
      const f = fbById(feedbackId);
      const v = validVerdict(f.id);
      if (!v || v.conclusion !== 'no_change') throw new MockPolicyError(400, 'bad_request', 'no "no change" verdict');
      v.confirmedAt = now();
      return feedbackDto(f);
    },
    reopen(feedbackId: number) {
      const f = fbById(feedbackId);
      const v = validVerdict(f.id);
      if (!v) throw new MockPolicyError(400, 'bad_request', 'no verdict');
      v.dismissed = true;
      return feedbackDto(f);
    },
    revert(versionId: number) {
      const old = byId(versionId);
      if (!old) throw new MockPolicyError(404, 'not_found', 'version not found');
      if (old.text === active(old.doc).text) throw new MockPolicyError(400, 'bad_request', 'same text as the active version');
      return versionDto(addVersion(old.doc, old.text, 'revert', { revertOf: old.id }));
    },
  };
  return service;
}

export type PolicyMock = ReturnType<typeof createPolicyMock>;
