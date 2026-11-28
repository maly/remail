import { useEffect, useState, type FormEvent } from 'react';
import type { ResearchDto, ResearchStatus, ResearchTurnDto } from '../../../src/types.ts';
import { ApiError, type Api } from '@/api';
import { formatDateTime, usd } from '@/lib/format';
import { ResearchMarkdown } from './ResearchMarkdown';
import { SafeLink } from './RichText';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './ui/sheet';
import { Textarea } from './ui/textarea';

/** The item whose research the panel shows; the panel itself never starts a research (V0.2 "Zjisti víc"). */
export interface ResearchTarget { editionId: number; itemId: string }

export const RESEARCH_ACTIVE: readonly ResearchStatus[] = ['queued', 'running'];

const ERRORS: Record<string, string> = {
  cancelled: 'Požadavek byl zrušen.',
  interrupted: 'Požadavek přerušil restart enginu.',
  timeout: 'Vypršel časový limit rešerše.',
  error_max_budget_usd: 'Požadavek vyčerpal svůj rozpočet dřív, než agent dopsal výsledek.',
  error_max_turns: 'Agent vyčerpal povolený počet kroků.',
  invalid_output: 'Agent nevrátil výsledek v požadované struktuře.',
  input_unclean: 'Vstup neprošel kontrolou soukromí, nic se neodeslalo.',
  agent_unavailable: 'Rešeršní agent (Claude Code) není dostupný.',
  item_unavailable: 'Položka už není dostupná.',
  no_session: 'Navazující dotaz nemá na co navázat.',
};
export const researchError = (code: string | null): string =>
  (code && ERRORS[code]) ?? (code?.startsWith('agent_exit_') ? 'Proces agenta skončil bez výsledku.' : 'Rešerše selhala.');

const apiErrorText = (e: unknown): string => {
  const code = e instanceof ApiError ? e.code : null;
  if (code === 'budget_exhausted') return 'Denní rozpočet rešerší je vyčerpaný. Ostatní funkce ReMailu běží dál.';
  if (code === 'busy') return 'V této rešerši už běží jiný požadavek.';
  if (code === 'unavailable') return 'Rešeršní agent (Claude Code) není dostupný.';
  return (e as Error).message;
};

// Running time as m:ss ("běží 1:52"), unambiguous unlike a bare "112 s" (elapsed, not remaining).
const elapsed = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function useTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, [active]);
  return now;
}

/** Side panel of a research (like the source panel). Reloads on every `version` change (SSE research_changed). */
export function ResearchPanel({ api, target, version, saved = false, onClose }: {
  api: Api; target: ResearchTarget | null; version: number; saved?: boolean; onClose(): void;
}) {
  return (
    <Sheet open={target !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      {target && <SheetContent aria-describedby={undefined}>
        <Body key={`${target.editionId}/${target.itemId}`} api={api} target={target} version={version} saved={saved} />
      </SheetContent>}
    </Sheet>
  );
}

function Body({ api, target, version, saved }: { api: Api; target: ResearchTarget; version: number; saved: boolean }) {
  const [d, setD] = useState<ResearchDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState('');

  useEffect(() => {
    let live = true;
    api.research(target.editionId, target.itemId).then((x) => { if (live) { setD(x); setError(null); } },
      (e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [api, target.editionId, target.itemId, version]);

  const act = async (fn: () => Promise<ResearchDto>) => {
    setBusy(true);
    setActionError(null);
    try { setD(await fn()); return true; } catch (e) { setActionError(apiErrorText(e)); return false; } finally { setBusy(false); }
  };
  const ask = async (q: string, source: 'suggested' | 'custom') => {
    if (await act(() => api.askResearch(target.editionId, target.itemId, q, source)) && source === 'custom') setQuestion('');
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (question.trim()) void ask(question.trim(), 'custom');
  };

  if (error && !d) return <><SheetTitle>Zjisti víc</SheetTitle><p className="warn-text">Rešerši se nepodařilo načíst: {error}</p></>;
  if (!d) return <><SheetTitle>Zjisti víc</SheetTitle><p className="meta"><span className="spin" />Načítám…</p></>;
  const last = d.turns[d.turns.length - 1];
  const lastOk = [...d.turns].reverse().find((t) => t.status === 'ok');
  return (
    <div data-testid="research-panel" className="research">
      <div className="eyebrow">Zjisti víc{d.itemNo !== undefined ? ` · Položka #${d.itemNo}` : ''}</div>
      <SheetTitle>{d.title}</SheetTitle>
      <SheetDescription>
        Rešerše z veřejných zdrojů, kterou připravil agent. Obsah webových stránek redakce neověřovala.
      </SheetDescription>
      {saved && <p className="meta mt-1" data-testid="research-saved">Rešerše se spustila kliknutím na Zjisti víc. Položka je uložená v záložce Uloženo na později, aby výsledek zůstal dostupný.</p>}
      {d.turns.map((t, i) => (
        <Turn key={t.id} turn={t} last={i === d.turns.length - 1} busy={busy}
          onCancel={() => void act(() => api.cancelResearch(target.editionId, target.itemId))}
          onRetry={() => void act(() => api.retryResearch(target.editionId, target.itemId))} />
      ))}
      {actionError && <p className="warn-text text-sm" role="alert">{actionError}</p>}
      {d.canAsk && lastOk && last === lastOk && (
        <div className="research-next" data-testid="research-next">
          <h3>Navazující otázky</h3>
          <div className="research-questions">
            {lastOk.questions.map((q) => (
              <button key={q} type="button" className="secondary" disabled={busy} onClick={() => void ask(q, 'suggested')}>{q}</button>
            ))}
          </div>
          <form onSubmit={submit} className="grid gap-2 mt-3">
            <label className="grid gap-1 text-sm">
              <span>Vlastní dotaz</span>
              <Textarea value={question} maxLength={2000} onChange={(e) => setQuestion(e.target.value)} name="question" />
            </label>
            <div><button type="submit" className="primary" disabled={busy || !question.trim()}>Zeptat se</button></div>
          </form>
        </div>
      )}
      <p className="meta mt-4" data-testid="research-budget" title="Nejde o skutečně účtovanou platbu.">
        Rešerše dnes {usd(d.budget.committedUsd)} z {usd(d.budget.capUsd)}, nejvýš {usd(d.budget.maxRequestUsd)} na dotaz
        (ekvivalent ceny podle ceníku API).
      </p>
    </div>
  );
}

function Turn({ turn: t, last, busy, onCancel, onRetry }: {
  turn: ResearchTurnDto; last: boolean; busy: boolean; onCancel(): void; onRetry(): void;
}) {
  const active = RESEARCH_ACTIVE.includes(t.status);
  const now = useTick(active && t.status === 'running');
  return (
    <section className="research-turn" data-testid="research-turn" data-status={t.status}>
      {t.kind === 'followup' && <p className="research-q"><strong>{t.questionSource === 'suggested' ? 'Navržená otázka' : 'Váš dotaz'}:</strong> {t.question}</p>}
      {t.status === 'ok' && <TurnResult turn={t} />}
      {active && (
        <p className="meta" role="status">
          <span className="spin" aria-hidden="true" />
          {t.status === 'queued' ? 'Čeká na volné místo pro rešerši…'
            : `${t.kind === 'research' ? 'Rešerše běží' : 'Hledám odpověď'}${t.startedAt ? ` ${elapsed(now - t.startedAt)}.` : '…'}`}
          {' '}Panel můžete zavřít, výsledek se uloží.
          {' '}<button type="button" className="link-btn" disabled={busy} onClick={onCancel}>Zrušit</button>
        </p>
      )}
      {!active && t.status !== 'ok' && (
        <p className="warn-text text-sm">
          {researchError(t.error)}
          {last && <> <button type="button" className="link-btn" disabled={busy} onClick={onRetry}>Zkusit znovu</button></>}
        </p>
      )}
    </section>
  );
}

function TurnResult({ turn: t }: { turn: ResearchTurnDto }) {
  return (
    <>
      {t.text?.trim() && <ResearchMarkdown text={t.text} />}
      {t.sources.length > 0 && (
        <details className="research-details">
          <summary>Zdroje ({t.sources.length})</summary>
          <ul className="research-sources">
            {t.sources.map((s, i) => (
              <li key={i}>
                {s.url ? <SafeLink href={s.url} label={s.title} fallbackLabel="zdroj" /> : <span>{s.title || 'zdroj'}</span>}
                <span className="meta"> · {s.kind === 'linked' ? 'odkaz z položky' : 'dohledaný zdroj'}</span>
                {s.usedFor && <span className="block meta">{s.usedFor}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {t.caveats.trim() && (
        <details className="research-details">
          <summary>Nejistoty</summary>
          <ResearchMarkdown text={t.caveats} />
        </details>
      )}
      <p className="meta research-meta">
        {t.finishedAt ? formatDateTime(t.finishedAt) : ''}
        {t.costUsd !== null ? ` · ≈ ${usd(t.costUsd)} (ekvivalent ceny API)` : ''}
      </p>
    </>
  );
}
