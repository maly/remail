import { createContext, useContext, useRef, useState, type FormEvent } from 'react';
import type { ExplanationDto, ExplanationKind, ViewItem } from '../../../src/types.ts';
import { ApiError, type Api } from '@/api';

/** V0.2 "Vysvětli": the API calls (App) the section of an item uses. Nothing is requested while rendering. */
export type ExplainApi = Pick<Api, 'explanations' | 'explain'>;
export const ExplainApiContext = createContext<ExplainApi | null>(null);

// Same normalization as the server (subject_key): case and whitespace do not make a different term or question.
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLocaleLowerCase('cs');
const keyOf = (kind: ExplanationKind, subject: string) => `${kind}:${norm(subject)}`;
export const MAX_QUESTION = 1000;

const ERRORS: Record<string, string> = {
  budget_exhausted: 'Denní rozpočet modelových volání je vyčerpaný.',
  timeout: 'Model neodpověděl včas.',
  policy_denied: 'Model teď není dostupný v povolené konfiguraci.',
  interrupted: 'Generování přerušil restart enginu.',
  invalid_output: 'Model nevrátil odpověď v požadované podobě.',
};
export const explainError = (code: string | null): string => (code && ERRORS[code]) ?? 'Vysvětlení se nepodařilo vygenerovat.';

function requestError(e: unknown): string {
  const code = e instanceof ApiError ? e.code : null;
  if (code === 'busy') return 'Právě se generují jiná vysvětlení, zkuste to za chvíli.';
  if (code === 'expired') return 'Vydání už není dostupné.';
  if (code === 'bad_request') return 'Požadavek nelze odeslat: otázka je prázdná, příliš dlouhá, nebo ji nelze bezpečně předat.';
  return (e as Error).message;
}

/** "Vysvětlit pojmy" under the text of an item: the editor's terms as buttons and the reader's own question (also for items
 * without terms, e.g. editions published before the editor proposed them). A click generates an explanation once; a stored
 * one only opens again. Blocks can be closed and reopened; explaining never saves the item. */
export function ExplainSection({ item, editionId, onResearch }: { item: ViewItem; editionId?: number; onResearch?(): void }) {
  const api = useContext(ExplainApiContext);
  const [entries, setEntries] = useState<ReadonlyMap<string, ExplanationDto>>(new Map());
  const [open, setOpen] = useState<string[]>([]);                     // keys of the open blocks, in opening order
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map());   // request errors (not stored)
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(new Map());     // key → subject shown while waiting
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState('');
  const loaded = useRef(false);
  if (!api || editionId === undefined) return null;
  const terms = item.terms ?? [];

  const put = (d: ExplanationDto) => setEntries((m) => new Map(m).set(keyOf(d.kind, d.subject), d));
  const toggle = <T,>(set: ReadonlySet<T>, v: T, on: boolean) => { const n = new Set(set); if (on) n.add(v); else n.delete(v); return n; };
  const openKey = (k: string) => setOpen((o) => (o.includes(k) ? o : [...o, k]));
  const close = (k: string) => setOpen((o) => o.filter((x) => x !== k));

  async function run(kind: ExplanationKind, subject: string): Promise<void> {
    const k = keyOf(kind, subject);
    openKey(k);
    setBusy((b) => toggle(b, k, true));
    setPending((p) => new Map(p).set(k, subject));
    setFailures((f) => { const n = new Map(f); n.delete(k); return n; });
    try {
      const d = await api!.explain(editionId!, item.id, kind, subject);
      const real = keyOf(d.kind, d.subject);                           // a question may come back masked ([URL])
      put(d);
      if (real !== k) setOpen((o) => [...o.filter((x) => x !== k && x !== real), real]);
    } catch (e) {
      setFailures((f) => new Map(f).set(k, requestError(e)));
    } finally {
      setBusy((b) => toggle(b, k, false));
      setPending((p) => { const n = new Map(p); n.delete(k); return n; });
    }
  }

  // Stored explanations of the item, read once on the first interaction (earlier questions, answers of another tab).
  function load(): void {
    if (loaded.current) return;
    loaded.current = true;
    api!.explanations(editionId!, item.id).then((list) => {
      setEntries((m) => {
        const n = new Map(m);
        for (const d of list) if (!n.has(keyOf(d.kind, d.subject))) n.set(keyOf(d.kind, d.subject), d);
        return n;
      });
    }, () => { loaded.current = false; });
  }

  function onTerm(term: string): void {
    load();
    const k = keyOf('term', term);
    if (open.includes(k)) return close(k);
    const d = entries.get(k);
    if (d?.status === 'ok') return openKey(k);
    if (!busy.has(k)) void run('term', term);
    else openKey(k);
  }

  function reopen(k: string, d: ExplanationDto): void {
    if (d.status === 'ok') openKey(k);
    else void run(d.kind, d.subject);
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    const q = question.trim();
    if (!q || q.length > MAX_QUESTION) return;
    const d = entries.get(keyOf('question', q));
    if (d?.status === 'ok') openKey(keyOf('question', q));
    else void run('question', q);
    setQuestion('');
  }

  const questions = [...entries.entries()].filter(([k, d]) => d.kind === 'question' && !open.includes(k));
  return (
    <div className="explain" data-testid="explain">
      <div className="explain-terms" role="group" aria-label="Vysvětlit pojmy">
        {terms.length > 0 && <span className="explain-label">Vysvětlit pojmy:</span>}
        {terms.map((t) => {
          const k = keyOf('term', t);
          const has = entries.get(k)?.status === 'ok';
          return (
            <button key={k} type="button" className={has ? 'explain-term has' : 'explain-term'} aria-expanded={open.includes(k)}
              title={has ? 'Zobrazit uložené vysvětlení' : 'Vysvětlit pojem (odpověď ze znalostí modelu)'} onClick={() => onTerm(t)}>
              {busy.has(k) && <span className="spin" aria-hidden="true" />}{t}
            </button>
          );
        })}
        <button type="button" className="explain-ask" aria-expanded={asking} onClick={() => { load(); setAsking((a) => !a); }}>
          {terms.length > 0 ? 'Zeptat se…' : 'Zeptat se k položce…'}
        </button>
      </div>
      {asking && (
        <form className="explain-form" onSubmit={submit}>
          <input type="text" value={question} maxLength={MAX_QUESTION} aria-label="Vlastní otázka k položce"
            placeholder="Vlastní otázka k položce" onChange={(e) => setQuestion(e.target.value)} />
          <button type="submit" className="explain-submit" disabled={!question.trim()}>Zeptat se</button>
        </form>
      )}
      {asking && questions.length > 0 && (
        <div className="explain-earlier" role="group" aria-label="Dřívější otázky">
          <span className="explain-label">Dřívější otázky:</span>
          {questions.map(([k, d]) => <button key={k} type="button" className="explain-term has" onClick={() => reopen(k, d)}>{d.subject}</button>)}
        </div>
      )}
      {open.map((k) => {
        const d = entries.get(k);
        const subject = d?.subject ?? pending.get(k) ?? '';
        const kind = d?.kind ?? (k.startsWith('term:') ? 'term' : 'question');
        const failure = failures.get(k);
        const running = busy.has(k) || d?.status === 'running';
        return (
          <section key={k} className="explain-block" aria-label={kind === 'term' ? `Vysvětlení: ${subject}` : `Odpověď: ${subject}`}>
            <div className="explain-head">
              <span className="explain-subject">{kind === 'term' ? subject : `Otázka: ${subject}`}</span>
              <button type="button" className="explain-close" aria-label="Zavřít vysvětlení" title="Zavřít" onClick={() => close(k)}>×</button>
            </div>
            {running ? <p className="meta" role="status"><span className="spin" aria-hidden="true" />Generuji odpověď…</p>
              : failure || d?.status === 'failed' ? (
                <p className="warn-text" role="alert">
                  {failure ?? explainError(d?.error ?? null)}{' '}
                  <button type="button" className="explain-retry" onClick={() => void run(kind, subject)}>Zkusit znovu</button>
                </p>
              ) : d?.answer ? (
                <>
                  <p className="explain-text">{d.answer}</p>
                  <p className="explain-basis">Odpověď ze znalostí modelu, bez webové rešerše.</p>
                  {d.needsCurrentInfo && (
                    <p className="explain-current">
                      Odpověď může záviset na aktuálních informacích, které model nemá.
                      {onResearch && <> <button type="button" className="research-btn" onClick={onResearch}>Zjisti víc</button></>}
                    </p>
                  )}
                </>
              ) : null}
          </section>
        );
      })}
    </div>
  );
}
