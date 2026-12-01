// Synthetic fixtures for the mock API. Entirely invented content (example.* domains, fictional people and
// organisations); no real mail text. Typed against the engine's boundary types so drift fails `tsc`.
import type { IncomingItemDto,
  AuthDetailDto, AuthMessageDto, BootstrapDto, EditionListItem, EditionView, ExplanationDto, ExplanationKind, ResearchDto, SectionKey,
  SourceDetailDto, SourceRow, StatusDto, TextSeg, ViewItem, ViewSource,
} from '../../../src/types.ts';

const H = 3600_000;
export const ACCOUNTS = ['prace@example.cz', 'doma@example.cz', 'spolek@example.org'];

/** Global link map as the server would restore it: unsafe / sensitive targets already have href = null. */
const LINKS: Record<string, string | null> = {
  URL1: 'https://knihovna.example.cz/akce/podzimni-cteni',
  URL2: 'https://www.example.org/zpravodaj/listopad',
  URL3: null, // sensitive (one-time login link) → only "odkaz v originálu"
  URL4: 'https://obec.example.cz/uredni-deska/oprava-vodovodu',
  URL5: null, // javascript: in the original, dropped by the server
  URL6: 'https://faktury.example.com/f/2026-1142',
  URL7: 'https://kurzy.example.net/novinky',
};

/** Parses `[URLn]` tokens of synthetic text into segments. */
export function segs(text: string): TextSeg[] {
  const out: TextSeg[] = [];
  let pos = 0;
  for (const m of text.matchAll(/\[(URL\d+)\]/g)) {
    if (m.index > pos) out.push({ t: 'text', v: text.slice(pos, m.index) });
    out.push({ t: 'link', ref: m[1], label: '', href: LINKS[m[1]] ?? null });
    pos = m.index + m[0].length;
  }
  if (pos < text.length) out.push({ t: 'text', v: text.slice(pos) });
  return out;
}

interface Msg { n: number; account: string; from: string; subject: string; body: string; ago: number; snippets?: string[] }

const MESSAGES: Msg[] = [
  { n: 1, account: ACCOUNTS[0], from: 'Účtárna Vzorek s.r.o. <ucetni@example.com>', subject: 'Faktura 2026-1142 – splatnost 5. 12.', ago: 20,
    body: 'Dobrý den,\n\nv příloze posíláme fakturu 2026-1142 za správu webu (4 800 Kč), splatnost 5. 12. 2026.\nOnline: [URL6]\n\nS pozdravem\nÚčtárna' },
  { n: 2, account: ACCOUNTS[1], from: 'Obec Horní Příklad <podatelna@obec.example.cz>', subject: 'Oprava vodovodu v ulici Lipová', ago: 18,
    body: 'Vážení občané,\n\nve čtvrtek 27. 11. od 8 do 14 hodin nepoteče voda v ulici Lipová. Cisterna bude u hasičárny.\nPodrobnosti: [URL4]' },
  { n: 3, account: ACCOUNTS[2], from: 'Jana Modrá <jana@example.org>', subject: 'Re: Výroční schůze spolku', ago: 15,
    body: 'Ahoj,\n\nmůžeš prosím do pátku poslat návrh rozpočtu na příští rok? Na schůzi ho budeme schvalovat.\n\nDíky, Jana\n\n> Kdy bude schůze?\n> 10. 12. v 18:00' },
  { n: 4, account: ACCOUNTS[1], from: 'Knihovna Příkladov <akce@knihovna.example.cz>', subject: 'Podzimní čtení a burza knih', ago: 12,
    body: 'Zveme vás na podzimní čtení 29. 11. od 17 hodin. Součástí je burza knih – přineste, co už nečtete.\nProgram: [URL1]\nOdhlásit odběr: [URL5]' },
  { n: 5, account: ACCOUNTS[0], from: 'Zpravodaj Technika <zpravodaj@example.org>', subject: 'Zpravodaj: listopad', ago: 9,
    body: 'ÚVODNÍK\nTento měsíc o bezpečnosti domácích sítí.\n\nKRÁTCE\nNový standard pro chytré zásuvky vstoupí v platnost v březnu.\n\nAKCE\nWebinář o zálohování 3. 12. zdarma.\nCelý zpravodaj: [URL2]\n\nInzerce: Kurzy programování se slevou [URL7]',
    snippets: ['ÚVODNÍK\nTento měsíc o bezpečnosti domácích sítí.\n\n', 'KRÁTCE\nNový standard pro chytré zásuvky vstoupí v platnost v březnu.\n\n', 'AKCE\nWebinář o zálohování 3. 12. zdarma.\nCelý zpravodaj: [URL2]\n\nInzerce: Kurzy programování se slevou [URL7]'] },
  { n: 6, account: ACCOUNTS[0], from: 'Systém Příklad <noreply@example.net>', subject: 'Přihlášení z nového zařízení', ago: 6,
    body: 'Někdo se přihlásil k vašemu účtu z nového zařízení. Pokud jste to nebyli vy, změňte heslo: [URL3]' },
  { n: 7, account: ACCOUNTS[2], from: 'Petr Zelený <petr@example.org>', subject: 'Fotky ze sbírky', ago: 4,
    body: 'Posílám pár fotek ze sobotní sbírky, vybralo se 12 300 Kč. Díky všem!' },
  { n: 8, account: ACCOUNTS[1], from: 'E-shop Ukázka <info@example.com>', subject: 'Black Friday: až 50 % dolů', ago: 3,
    body: 'Jen tento víkend slevy až 50 % na vybrané zboží. Neváhejte!' },
];

export function sourcesFor(publishedAt: number): ViewSource[] {
  return MESSAGES.flatMap((m) => {
    const base = { account: m.account, gmailId: `18c0f${m.n}a2b3c4d5e6`, receivedAt: publishedAt - m.ago * H, from: m.from, subject: m.subject,
      gmailUrl: `https://mail.google.com/mail/?authuser=${encodeURIComponent(m.account)}#all/18c0f${m.n}a2b3c4d5e6` };
    const whole: ViewSource = { ref: `#${m.n}`, n: m.n, k: null, ...base };
    return [whole, ...(m.snippets ?? []).map((_, i): ViewSource => ({ ref: `#${m.n}.${i + 1}`, n: m.n, k: i + 1, ...base }))];
  });
}

type ItemSpec = { title: string; summary: string; detail?: string; sources: string[]; links?: Array<{ label: string; ref: string }>; terms?: string[] };

const ITEMS: Record<SectionKey, ItemSpec[]> = {
  stalo_se: [
    { title: 'Ve čtvrtek nepoteče voda v Lipové', summary: 'Obec ohlásila opravu vodovodu: 27. 11. od 8 do 14 hodin bez vody, cisterna u hasičárny.',
      detail: 'Oznámení je na úřední desce [URL4]. Jde o plánovanou opravu, náhradní zásobování zajišťuje obec.', sources: ['#2'], links: [{ label: 'Úřední deska', ref: '[URL4]' }] },
    { title: 'Přihlášení k účtu z nového zařízení', summary: 'Služba hlásí přihlášení z neznámého zařízení. Pokud to nebylo vaše přihlášení, doporučuje změnu hesla.',
      sources: ['#6'], links: [{ label: 'Změna hesla', ref: '[URL3]' }] },
  ],
  potrebuje: [
    { title: 'Jana chce do pátku návrh rozpočtu spolku', summary: 'Na výroční schůzi 10. 12. se bude schvalovat rozpočet na příští rok; Jana žádá návrh do pátku.',
      detail: 'Požadavek je přímý a adresný. Termín schůze vyplývá z citované korespondence.', sources: ['#3'] },
    { title: 'Faktura 2026-1142 se splatností 5. 12.', summary: 'Účtárna Vzorek poslala fakturu 4 800 Kč za správu webu, splatnou 5. 12. 2026.', sources: ['#1'], links: [{ label: 'Faktura online', ref: '[URL6]' }] },
  ],
  zajimave: [
    { title: 'Podzimní čtení a burza knih v knihovně', summary: 'Knihovna zve 29. 11. od 17 hodin na čtení spojené s burzou knih. [URL1]', sources: ['#4'], links: [{ label: 'Program', ref: '[URL1]' }, { label: 'Odhlášení', ref: '[URL5]' }] },
    { title: 'Nový standard pro chytré zásuvky od března', summary: 'Podle zpravodaje vstoupí v březnu v platnost nový standard pro chytré zásuvky; jde o tvrzení vydavatele.',
      detail: 'Stejné číslo zpravodaje nabízí 3. 12. bezplatný webinář o zálohování.', sources: ['#5.2', '#5.3'], links: [{ label: 'Celý zpravodaj', ref: '[URL2]' }],
      terms: ['chytrá zásuvka', 'Matter', 'zálohování'] },
  ],
  dalsi: [
    { title: 'Sbírka spolku vynesla 12 300 Kč', summary: 'Petr poslal fotky ze sobotní sbírky a poděkování.', sources: ['#7'] },
  ],
};

const SECTION_TITLES: Record<SectionKey, string> = {
  stalo_se: 'Co se stalo a měl bych o tom vědět?', potrebuje: 'Co ode mě někdo potřebuje?',
  zajimave: 'Co by mě mohlo zajímat?', dalsi: 'Co dalšího přišlo?',
};

export function buildView(buildId: number, publishedAt: number, label: string, trigger: 'scheduled' | 'adhoc', variant: 'full' | 'incomplete' | 'sparse'): EditionView {
  const sources = sourcesFor(publishedAt);
  const byRef = new Map(sources.map((s) => [s.ref, s]));
  const keys = Object.keys(ITEMS) as SectionKey[];
  return {
    buildId, assemblerVersion: 1, publishedAt, label, trigger, messageCount: MESSAGES.length, accounts: ACCOUNTS,
    incompleteAccounts: variant === 'incomplete' ? [{ account: ACCOUNTS[2], reason: 'vypršela autorizace' }] : [],
    unavailableCount: variant === 'incomplete' ? 1 : 0,
    sections: keys.map((key) => ({
      key, title: SECTION_TITLES[key],
      items: (variant === 'sparse' && key === 'potrebuje' ? [] : ITEMS[key]).map((it, i): ViewItem => ({
        id: `${key}.${i}`, section: key, title: segs(it.title), summary: segs(it.summary), detail: segs(it.detail ?? ''),
        sources: it.sources.map((r) => byRef.get(r)).filter((s): s is ViewSource => !!s),
        links: (it.links ?? []).map((l) => ({ ...l, href: LINKS[l.ref.slice(1, -1)] ?? null })),
        no: buildId * 100 + keys.indexOf(key) * 10 + i + 1,   // persistent item number ("Položka #…")
        ...(it.terms ? { terms: it.terms } : {}),                // V0.2 "Vysvětli" (assembler v3)
      })),
    })),
  };
}

export function sourceRows(view: EditionView): SourceRow[] {
  const cited = new Map<string, string[]>();
  for (const s of view.sections) for (const it of s.items) for (const src of it.sources) {
    const whole = `#${src.n}`;
    cited.set(whole, [...new Set([...(cited.get(whole) ?? []), it.id])]);
  }
  return sourcesFor(view.publishedAt).filter((s) => s.k === null).map((s) => ({
    ...s, citedBy: cited.get(s.ref) ?? [], snippets: MESSAGES.find((m) => m.n === s.n)?.snippets?.length ?? null,
  }));
}

export function sourceDetail(view: EditionView, ref: string): SourceDetailDto | null {
  const s = sourcesFor(view.publishedAt).find((x) => x.ref === ref);
  const m = s && MESSAGES.find((x) => x.n === s.n);
  if (!s || !m) return null;
  let range: { start: number; end: number } | null = null;
  if (s.k !== null && m.snippets) {
    const start = m.snippets.slice(0, s.k - 1).reduce((a, x) => a + x.length, 0);
    range = { start, end: start + m.snippets[s.k - 1].length };
  }
  return { ...s, subjectSegs: segs(m.subject), body: segs(m.body), range };
}

export function listItem(v: EditionView): EditionListItem {
  return { id: v.buildId, publishedAt: v.publishedAt, label: v.label, trigger: v.trigger, messageCount: v.messageCount,
    incomplete: v.incompleteAccounts.length > 0 || v.unavailableCount > 0 };
}

export function authMessages(now: number): AuthMessageDto[] {
  return [{ account: ACCOUNTS[0], gmailId: 'auth0001', receivedAt: now - 0.3 * H, from: 'Banka Příklad <noreply@banka.example.com>', subject: 'Váš ověřovací kód' }];
}
// V0.2 "Příchozí pošta": messages in no edition yet (newest first).
export function incoming(now: number): IncomingItemDto[] {
  return [
    { account: ACCOUNTS[0], gmailId: 'in0001', receivedAt: now - 4 * 60_000, from: 'Obchod Příklad <info@obchod.example.com>',
      subject: 'Objednávka č. 4471 odeslána', auth: false, content: 'ok' },
    { account: ACCOUNTS[1], gmailId: 'in0002', receivedAt: now - 12 * 60_000, from: 'Banka Příklad <noreply@banka.example.com>',
      subject: 'Váš ověřovací kód [KÓD]', auth: true, content: 'ok' },
  ];
}
export function authDetail(m: AuthMessageDto): AuthDetailDto {
  return { ...m, codes: ['482 913'], links: [{ href: 'https://banka.example.com/overit?t=SYNTHETIC', sensitive: true }],
    gmailUrl: `https://mail.google.com/mail/?authuser=${encodeURIComponent(m.account)}#all/${m.gmailId}` };
}

export function status(now: number, o: { pending: number; activeBuild: StatusDto['activeBuild']; bootstrap: BootstrapDto['status']; lastFailure?: StatusDto['lastFailure'] }): StatusDto {
  return {
    serverNow: now,
    accounts: [
      { account: ACCOUNTS[0], status: 'ok', lastOkAt: now - 2 * 60_000, error: null },
      { account: ACCOUNTS[1], status: 'ok', lastOkAt: now - 3 * 60_000, error: null },
      { account: ACCOUNTS[2], status: 'needs_reauth', lastOkAt: now - 30 * H, error: 'invalid_grant' },
    ],
    pending: o.pending, unavailable: 1, historical: 412, bootstrap: o.bootstrap, activeBuild: o.activeBuild,
    lastFailure: o.lastFailure ?? null,
    budget: { day: '2026-11-26', committedUsd: 0.42, targetUsd: 2, capUsd: 5, overTarget: false, overrun: false },
    nextSlot: { utc: now + 5 * H, label: 'odpolední' }, jevEnabled: true, incomingRev: '1',
  };
}

export function bootstrap(state: BootstrapDto['status']): BootstrapDto {
  return {
    status: state, activationFrom: Date.UTC(2026, 10, 16, 6), t20Count: 177,
    report: state === 'scanned' ? { marksFound: 177, marksMissing: 0, windowGaps: 2, pendingByDay: { '2026-11-19': 61, '2026-11-20': 58 }, unavailableAccounts: [], jev: 'podmínky zpracování dat nedoloženy' } : null,
    reportSha256: state === 'scanned' ? '3f1c0d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f10' : null,
    boundary: null, counts: { pending: 315, processed: 0, processed_t20: 177, historical: 1204 }, jevTerms: 'pending',
  };
}

// V0.2 "Zjisti víc": a research in a given state (finished = one research turn with sources, questions and caveats).
export function research(editionId: number, itemId: string, title: string, now: number,
  state: 'running' | 'ok' | 'failed' = 'ok', followups: Array<{ question: string; source: 'suggested' | 'custom'; status?: 'running' | 'ok' }> = []): ResearchDto {
  const budget = { day: '2026-11-26', committedUsd: 0.86, capUsd: 5, maxRequestUsd: 3, basis: 'api_list_price_equivalent' as const };
  const base = { error: null, sources: [], questions: [], caveats: '', createdAt: now - 120_000, startedAt: now - 110_000, finishedAt: null,
    costUsd: null, model: 'claude-sonnet-5-5' };
  const first = state === 'ok'
    ? { ...base, id: 1, kind: 'research' as const, question: null, questionSource: null, status: 'ok' as const, finishedAt: now - 30_000, costUsd: 0.43,
      text: 'Inkling 2 Mini je nový malý model s otevřenými vahami.\n\nNezávislá měření ukazují menší náskok, než uvádí výrobce.',
      sources: [{ title: 'Oznámení výrobce', url: 'https://vendor.example/news', kind: 'linked' as const, usedFor: 'Datum a parametry.' },
        { title: 'Nezávislé měření', url: 'https://bench.example/inkling', kind: 'additional' as const, usedFor: 'Srovnání.' },
        { title: 'Podvržený', url: null, kind: 'additional' as const, usedFor: 'Nebezpečná adresa se nezobrazí jako odkaz.' }],
      questions: ['Jak si model stojí na stejném harnessu?', 'Kolik paměti potřebuje kvantizace Q4?', 'Jaká je licence vah?'],
      caveats: 'Datum vyřazení starších modelů se nepodařilo ověřit.' }
    : { ...base, id: 1, kind: 'research' as const, question: null, questionSource: null, status: state, text: null,
      error: state === 'failed' ? 'timeout' : null, finishedAt: state === 'failed' ? now - 10_000 : null };
  const turns: ResearchDto['turns'] = [first, ...followups.map((f, i) => ({ ...base, id: i + 2, kind: 'followup' as const, question: f.question,
    questionSource: f.source, status: f.status ?? 'ok', text: f.status === 'running' ? null : `Odpověď na: ${f.question}`,
    questions: f.status === 'running' ? [] : [`Další otázka ${i + 1}a?`, `Další otázka ${i + 1}b?`, `Další otázka ${i + 1}c?`],
    finishedAt: f.status === 'running' ? null : now }))];
  const last = turns[turns.length - 1];
  return { editionId, itemId, title, createdAt: now - 120_000, status: last.status, turns, saved: true, budget,
    canAsk: first.status === 'ok' && last.status === 'ok' };
}

// V0.2 "Vysvětli": a stored explanation (synthetic answer from the model's knowledge, never a web search).
export function explanation(editionId: number, itemId: string, kind: ExplanationKind, subject: string, now: number, id = 1,
  o: Partial<ExplanationDto> = {}): ExplanationDto {
  const answer = kind === 'term'
    ? `${subject} je pojem, který se v položce objevuje v souvislosti s jejím sdělením. Syntetická odpověď mock serveru: stručné vysvětlení, k čemu pojem slouží a jak souvisí s položkou.`
    : 'Syntetická odpověď mock serveru na vlastní otázku čtenáře, přizpůsobená její povaze.';
  return { id, editionId, itemId, kind, subject, status: 'ok', error: null, answer, needsCurrentInfo: kind === 'question',
    basis: 'model_knowledge', createdAt: now, finishedAt: now, ...o };
}
