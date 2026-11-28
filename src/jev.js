import { prepareAiText } from './mask.js';
import { mapLimit } from './util.js';

// Jev (TypeSafe System One), see https://docs.typesafe.ai/primitives/choice
export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-1.14.0';
const TIMEOUT_MS = 60_000;
export const BATCH_MAX = 100; // "Vyhodnotit zobrazené": one displayed page at most
const BATCH_CONCURRENCY = 4;

// L0 dimensions, option meanings and dimension notes, verbatim from .devdoc/ReMail_L0_dimenzie.md (v3).
// Items marked "user 2026-11-21" were revised after the first real evaluations; test/jev.test.js checks the spec matches.
// Question keys are plain ASCII; the Czech dimension name goes to the instructions.
export const DIMENSIONS = [
  {
    key: 'message_type',
    label: 'Typ zprávy',
    note: 'Typ je hlavní charakteristika zprávy, nikoli záruka, že obsahuje pouze jeden druh sdělení.',
    options: {
      Autentizace: 'OTP, magic link, aktivace účtu, potvrzení registrace, reset hesla. Zprávy, které může být potřeba zpřístupnit okamžitě.',
      Korespondence: 'Přímá komunikace mezi lidmi: dotazy, odpovědi, domluvy.',
      Finance: 'Faktury, platby, upomínky, splatnosti, výzvy k zaplacení.',
      Transakce: 'Objednávky, doručení, rezervace, potvrzení nebo změny provedených operací.',
      Newsletter: 'Zprávy s informačním obsahem, často pravidelné přehledy novinek; kandidáti na další rozbor obsahu v L1.',
      'Automatický report': 'Strojově generované výstupy monitoringu, zálohování, kontrol a robotů.',
      Upozornění: 'Bezpečnostní incidenty, výpadky, problémy a změny stavu oznámené samostatnou zprávou.',
      Propagace: 'Reklamy, obchodní nabídky, slevy a cold mailing (nevyžádaná individuální obchodní oslovení).',
      Ostatní: 'Zprávy, které nelze přiměřeně přiřadit k žádnému z uvedených typů.',
    },
  },
  {
    key: 'required_reaction',
    label: 'Požadovaná reakce',
    note:
      'Jakou reakci odesílatel skutečně očekává od příjemce? Rozlišuj požadavek na jednání od dobrovolné nabídky, ' +
      'pozvánky či marketingové výzvy. Výzvy typu „Kupte“, „Hlasujte“, „Objevte“ nebo „Prozkoumejte“ samy o sobě ' +
      'neznamenají požadovanou reakci.',
    options: {
      'Provést akci': 'Odesílatel požaduje konkrétní úkon, např. zaplatit, doplnit údaje nebo něco nastavit.',
      Odpovědět: 'Odesílatel klade příjemci otázku nebo se od něj dožaduje informací.', // user 2026-11-21
      'Rozhodnout / schválit': 'Odesílatel žádá o výběr varianty, rozhodnutí nebo autorizaci.',
      'Vzít na vědomí': // user 2026-11-21
        'Odesílatel oznamuje něco, co se týká služby, účtu, objednávky, smlouvy či jiné věci, kterou příjemce má nebo ' +
        'používá (z kontextu zprávy patrné), např. změnu podmínek, vylepšení služby nebo potvrzení provedené akce, ' +
        'aniž by očekával reakci; nebo výslovně žádá o seznámení s informací či její potvrzení, ale ne o další věcný úkon.',
      Žádná: // user 2026-11-21
        'Zpráva nevyžaduje reakci a neoznamuje nic k věci, kterou příjemce má nebo používá. Zahrnuje obecné informace ' +
        '(např. jak se odesílateli daří, „zima se blíží“), dobrovolné nabídky, reklamní výzvy a pozvánky k účasti.',
      Nejasné: 'Z textu nelze spolehlivě určit, zda nebo jakou reakci odesílatel požaduje.',
    },
  },
  {
    key: 'urgency',
    label: 'Časová naléhavost',
    note:
      'Urči časovou naléhavost požadovaného jednání nebo časově kritické události. Rozlišuj skutečnou lhůtu ' +
      'od konce dobrovolné příležitosti. Konec slevy, hlasování nebo reklamní akce sám o sobě nepředstavuje naléhavost.',
    options: {
      Okamžitá: 'Zpráva se týká krátkého časového okna nebo výslovně požaduje okamžité jednání, např. OTP či magic link.',
      'Konkrétní termín': // user 2026-11-21
        'Konkrétní lhůta pro požadované jednání nebo časově kritickou událost. Nezahrnuje pouhé datum konce dobrovolné nabídky či příležitosti.',
      'Brzy bez termínu': 'Naznačuje časovou naléhavost, ale neuvádí přesnou lhůtu.',
      Žádná: 'Žádná skutečná časová naléhavost. Může obsahovat datum konce dobrovolné nabídky, hlasování nebo akce.', // user 2026-11-21
      Nejasné: 'Časový požadavek nelze ze zprávy spolehlivě určit.',
    },
  },
  {
    key: 'state_change',
    label: 'Změna stavu / problém',
    note: '',
    options: {
      Ano: 'Zpráva oznamuje změnu stavu, odchylku nebo problém: např. „objednávka odeslána“, „záloha selhala“, „služba nedostupná“. Změna nemusí být negativní.',
      Ne: 'Neoznamuje konkrétní změnu stavu ani problém; např. běžné potvrzení „kontrola proběhla, vše v pořádku“.',
      Nejasné: 'Není zřejmé, zda popisuje novou událost, změnu či problém.',
    },
  },
  {
    key: 'multiple_topics',
    label: 'Více samostatných témat',
    note: '',
    options: {
      Ano: 'Zpráva obsahuje více samostatných sdělení nebo témat, např. newsletter s několika novinkami. Může být vhodné rozložit ji v L1.',
      Ne: 'Zpráva se věnuje jednomu hlavnímu sdělení nebo tématu.',
      Nejasné: 'Rozdělení na samostatná témata nelze spolehlivě určit.',
    },
  },
];

// Interpretation rules of the L0 spec, shared by every question.
const RULES =
  'Vyhodnocuje se e-mailová zpráva (předmět a tělo; adresy URL jsou nahrazeny značkou [URL]). ' +
  'Dimenze popisuje obsah a charakter zprávy, nikoli její důležitost nebo hodnotu pro konkrétního člověka. ' +
  'Dimenze se vyhodnocují nezávisle; typ zprávy neurčuje automaticky reakci, naléhavost ani další příznaky. ' +
  'Žádná hodnota nevyjadřuje osobní relevanci, zajímavost nebo důležitost. ' +
  'Nehodnotí se pravdivost tvrzení ani oprávněnost požadavků odesílatele.';

// The exact request body sent to Jev: only the URL-masked, normalized subject and body (no sender, account or id).
// `redact` (optional, default identity) runs after URL masking and before normalization, e.g. secret/code redaction
// for the engine (architecture §4, D4); the test tool keeps calling it without one.
export function buildRequest(message, redact = (s) => s) {
  return {
    model: JEV_MODEL,
    state: { subject: prepareAiText(message.subject, redact), body: prepareAiText(message.body, redact) },
    questions: Object.fromEntries(
      DIMENSIONS.map((d) => [
        d.key,
        { type: 'choice', instructions: `Dimenze „${d.label}“. ${d.note ? d.note + ' ' : ''}${RULES}`, criteria: d.options },
      ]),
    ),
  };
}

// `kind` (optional): 'transport' (no HTTP response), 'http' (error status) or 'invalid' (unusable response body).
export class JevError extends Error {
  constructor(message, status, kind) {
    super(message);
    this.status = status;
    if (kind) this.kind = kind;
  }
}

const STATUS_TEXT = {
  400: 'požadavek odmítnut (např. zpráva přesahuje kontext modelu)',
  401: 'neplatný nebo chybějící API klíč',
  403: 'neplatný nebo chybějící API klíč',
  413: 'požadavek je příliš velký',
  422: 'neplatný formát požadavku',
  429: 'překročen limit požadavků, zkuste to později',
  529: 'služba je přetížená, zkuste to později',
};

// Only technical facts of an API error. A 422 `detail[].input` may echo message text, so it is dropped.
function errorDetail(data) {
  const d = data?.detail;
  if (typeof d === 'string') return d.slice(0, 200);
  if (Array.isArray(d)) return d.slice(0, 3).map((x) => `${(x?.loc ?? []).join('.')}: ${x?.msg} (${x?.type})`).join('; ');
  // e.g. 403 {"detail":{"error_type":"authentication_error","message":"Must supply an API key! ..."}}
  if (d && typeof d === 'object') return [d.error_type ?? d.type, d.message].filter((x) => typeof x === 'string').join(': ').slice(0, 200);
  return '';
}

// Rejects a response that lacks a choice for any of the five dimensions (nothing is stored then).
export function checkResponse(r) {
  const missing = DIMENSIONS.filter((d) => {
    const a = r?.answers?.[d.key];
    return typeof a?.choice !== 'string' || typeof a?.confidence !== 'number' || typeof a?.probabilities !== 'object';
  });
  if (missing.length || typeof r?.usage !== 'object') {
    throw new JevError(`Jev vrátil neúplnou odpověď (chybí: ${missing.map((d) => d.key).join(', ') || 'usage'})`, undefined, 'invalid');
  }
  return r;
}

// Returns classify(request, signal?) -> the parsed, unmodified JSON response of Jev. `fetch` is injectable for tests.
// The optional `signal` (engine) aborts the call in addition to the built-in 60 s timeout.
export function createJev({ apiKey, fetch = globalThis.fetch }) {
  return async function classify(request, signal) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res;
    try {
      res = await fetch(JEV_ENDPOINT, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      const why = signal?.aborted ? 'volání přerušeno'
        : e?.name === 'TimeoutError' ? `bez odpovědi do ${TIMEOUT_MS / 1000} s` : `síťová chyba (${e?.cause?.code ?? e?.name ?? 'unknown'})`;
      throw new JevError(`Jev: ${why}`, undefined, 'transport');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      // non-JSON body (e.g. a proxy error page)
    }
    if (!res.ok) {
      const detail = errorDetail(data);
      throw new JevError(`Jev: HTTP ${res.status} – ${STATUS_TEXT[res.status] ?? 'chyba API'}${detail ? ` (${detail})` : ''}`, res.status, 'http');
    }
    if (!data) throw new JevError('Jev: odpověď není JSON', undefined, 'invalid');
    return checkResponse(data);
  };
}

// Classifies one cached message and stores the evaluation as a new file (never overwrites).
export async function evaluateMessage({ cache, classify, corpusId, account, id }) {
  const message = cache.readMessage(account, id);
  if (!message) throw new JevError('Zpráva není v cache');
  const request = buildRequest(message);
  const response = await classify(request);
  const record = {
    corpusId,
    account,
    id,
    evaluatedAt: new Date().toISOString(),
    requestedModel: request.model,
    model: response.model,
    endpoint: JEV_ENDPOINT,
    request, // exact body sent; the API key travels only in the Authorization header
    response, // complete original JSON response
  };
  record.file = cache.writeEvaluation(record);
  return record;
}

// "Vyhodnotit zobrazené" (user request 2026-11-21): (re)evaluates the given messages, i.e. the page shown in the list.
// Every message gets a new evaluation (previous ones are kept); only a message being evaluated right now is skipped.
// A failing message is counted and the others continue; nothing is stored for it.
// `inFlight` (Set of "account/id") is shared with the single-message button, so no message is evaluated twice at once.
export async function evaluateMany({ cache, classify, corpusId, items, inFlight = new Set(), onProgress }) {
  const out = { evaluated: 0, skipped: 0, errors: 0, lastError: null };
  let done = 0;
  await mapLimit(items, BATCH_CONCURRENCY, async ({ account, id }) => {
    const key = `${account}/${id}`;
    if (inFlight.has(key)) out.skipped++;
    else {
      inFlight.add(key);
      try {
        await evaluateMessage({ cache, classify, corpusId, account, id });
        out.evaluated++;
      } catch (e) {
        out.errors++;
        out.lastError = e instanceof JevError ? e.message : 'neočekávaná chyba';
      } finally {
        inFlight.delete(key);
      }
    }
    onProgress?.(++done, out);
  });
  return out;
}

// Chosen value and confidence per dimension, for the message list.
export function summarize(evaluation) {
  const answers = evaluation?.response?.answers;
  if (!answers) return null;
  return Object.fromEntries(DIMENSIONS.map((d) => [d.key, answers[d.key] && { choice: answers[d.key].choice, confidence: answers[d.key].confidence }]));
}
