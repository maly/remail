import { useEffect, useState } from 'react';
import type { BuildPhase, StatusDto } from '../../../src/types.ts';
import { FAIL_REASONS, PHASES, formatShort, formatTime, phaseLabel, plural, usd } from '@/lib/format';

export type AdHocState = { kind: 'idle' } | { kind: 'sending' } | { kind: 'info' | 'error'; text: string };
export type SyncState = { kind: 'idle' } | { kind: 'running' } | { kind: 'error'; text: string };

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, [active]);
  return now;
}

// Phone width (same breakpoint as index.css). jsdom has no matchMedia: treated as wide.
const NARROW = '(max-width: 640px)';
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(NARROW).matches);
  useEffect(() => {
    const m = window.matchMedia?.(NARROW);
    if (!m) return;
    const on = () => setNarrow(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
}

/** Operational strip between the masthead and the edition (prototype v5 `.live`, not part of K3/4). */
export function LiveBar({ status, connected, adhoc, onAdHoc, sync, onSync, clockSkew }: {
  status: StatusDto; connected: boolean; adhoc: AdHocState; onAdHoc(): void; sync: SyncState; onSync(): void; clockSkew: number;
}) {
  const b = status.activeBuild;
  const now = useNow(b !== null) - clockSkew;
  const narrow = useNarrow();
  const warn = status.accounts.some((a) => a.status === 'error' || a.status === 'needs_reauth') || status.lastFailure !== null;
  // A healthy engine is one quiet line; the full bar appears only when there is something to report or something running.
  const budget = status.budget;
  const quiet = !warn && b === null && connected && adhoc.kind === 'idle' && sync.kind === 'idle' && status.unavailable === 0
    && status.accounts.every((a) => a.status === 'ok') && !budget.overTarget && !budget.overrun && budget.committedUsd < budget.capUsd;
  const actions = (
    <span className="live-actions ml-auto flex items-center gap-3">
      {adhoc.kind === 'info' && <span data-testid="adhoc-msg">{adhoc.text}</span>}
      {adhoc.kind === 'error' && <span className="warn-text" data-testid="adhoc-msg">{adhoc.text}</span>}
      {sync.kind === 'error' && <span className="warn-text" data-testid="sync-msg">{sync.text}</span>}
      <button type="button" className="secondary" onClick={onSync} disabled={sync.kind === 'running'}
        title="Hned zkontrolovat novou poštu ve všech schránkách (jinak každých 5 minut)">
        {sync.kind === 'running' ? 'Synchronizuji…' : 'Synchronizovat teď'}
      </button>
      <button type="button" className="primary" onClick={onAdHoc}
        disabled={b !== null || adhoc.kind === 'sending' || status.bootstrap !== 'resolved'}
        title={status.bootstrap !== 'resolved' ? 'Nejdřív je potřeba dokončit inicializaci' : 'Sestavit mimořádné vydání z dosud nezpracované pošty'}>
        {adhoc.kind === 'sending' ? 'Odesílám…' : 'Vydat teď'}
      </button>
    </span>
  );
  if (quiet) {
    const n = status.accounts.length;
    return (
      <div className="live quiet" role="status" aria-live="polite" data-testid="livebar" data-quiet="true">
        <strong data-testid="pending">{plural(status.pending, 'nezpracovaná zpráva', 'nezpracované zprávy', 'nezpracovaných zpráv')}</strong>
        <span className="meta">Další vydání {formatTime(status.nextSlot.utc)} ({status.nextSlot.label})</span>
        {status.research && status.research.active > 0 && (
          <span className="meta" data-testid="research-live" title="Rešerše běží na pozadí; výsledek najdete u položky (Zjisti víc).">
            <span className="spin" aria-hidden="true" />{plural(status.research.active, 'rešerše běží', 'rešerše běží', 'rešerší běží')}
          </span>
        )}
        <details className="live-more">
          <summary>
            {n === 1 ? 'Schránka v pořádku' : `${plural(n, 'schránka', 'schránky', 'schránek')} v pořádku`}
            {narrow ? ' · synchronizace a vydání' : ''}
          </summary>
          <div className="live-more-body">
            <AccountStatus accounts={status.accounts} />
            <BudgetHint budget={budget} />
            {/* On a phone the healthy line stays one line: the two operations wait behind the disclosure. */}
            {narrow && actions}
          </div>
        </details>
        {!narrow && actions}
      </div>
    );
  }
  return (
    <div className={warn ? 'live warn' : 'live'} role="status" aria-live="polite" data-testid="livebar">
      <span>
        <strong data-testid="pending">{plural(status.pending, 'nezpracovaná zpráva', 'nezpracované zprávy', 'nezpracovaných zpráv')}</strong>
        {status.unavailable > 0 && <span className="warn-text"> · {plural(status.unavailable, 'nedostupná', 'nedostupné', 'nedostupných')}</span>}
      </span>
      <AccountStatus accounts={status.accounts} />
      {b ? <BuildProgress phase={b.phase} elapsed={Math.max(0, now - b.startedAt)} limit={b.deadlineAt - b.startedAt} />
        : status.lastFailure ? (
          <span className="warn-text" data-testid="last-failure">
            Poslední redakce {formatShort(status.lastFailure.at)} selhala: {FAIL_REASONS[status.lastFailure.reason] ?? status.lastFailure.reason}.
            {status.lastFailure.retryAt !== null
              ? <> Další pokus v {formatTime(status.lastFailure.retryAt)}, zprávy čekají.</>
              : <> Zprávy zůstaly pro další vydání.</>}
          </span>
        ) : <span>Další vydání {formatTime(status.nextSlot.utc)} ({status.nextSlot.label})</span>}
      <BudgetHint budget={status.budget} />
      {status.research && status.research.active > 0 && (
        <span data-testid="research-live" title="Rešerše běží na pozadí; výsledek najdete u položky (Zjisti víc).">
          <span className="spin" aria-hidden="true" />{plural(status.research.active, 'rešerše běží', 'rešerše běží', 'rešerší běží')}
        </span>
      )}
      {!connected && <span className="warn-text" title="Živé aktualizace jsou přerušené, obnoví se samy">● offline</span>}
      {actions}
    </div>
  );
}

// Tooltip of an account in plain Czech; a raw provider code (e.g. invalid_grant) only as the technical detail at the end.
function accountHint(a: StatusDto['accounts'][number]): string | undefined {
  if (a.status === 'needs_reauth') return `Přihlášení ke schránce vypršelo, ReMail ji nesynchronizuje. Znovu ji autorizujte.${a.error ? ` (Technicky: ${a.error})` : ''}`;
  if (a.status === 'error') return `Synchronizace schránky selhala, zkusí se znovu.${a.error ? ` (Technicky: ${a.error})` : ''}`;
  return undefined;
}

function AccountStatus({ accounts }: { accounts: StatusDto['accounts'] }) {
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1" data-testid="accounts">
      {accounts.map((a) => {
        const cls = a.status === 'ok' ? 'dot' : a.status === 'unknown' ? 'dot idle' : 'dot warn';
        const label = a.status === 'ok' ? (a.lastOkAt ? `synchronizováno ${formatTime(a.lastOkAt)}` : 'v pořádku')
          : a.status === 'needs_reauth' ? 'vypršela autorizace' : a.status === 'error' ? 'chyba synchronizace' : 'čeká na první synchronizaci';
        return (
          <span key={a.account} className="acct" title={accountHint(a)}>
            <i className={cls} aria-hidden="true" />{a.account}
            <span className={a.status === 'ok' || a.status === 'unknown' ? 'meta' : 'warn-text'}> · {label}</span>
            {a.status === 'needs_reauth' && <> · <a href="/auth/google">Znovu autorizovat</a></>}
          </span>
        );
      })}
    </span>
  );
}

function BuildProgress({ phase, elapsed, limit }: { phase: BuildPhase; elapsed: number; limit: number }) {
  const idx = PHASES.findIndex((p) => p.key === phase);
  return (
    <span data-testid="build-progress">
      <span className="spin" aria-hidden="true" />
      <strong>Probíhá redakce</strong> · {phaseLabel(phase)} · {Math.round(elapsed / 1000)} s z {Math.round(limit / 1000)} s
      <span className="phases" aria-hidden="true">
        {PHASES.map((p, i) => <i key={p.key} className={i < idx ? 'done' : i === idx ? 'now' : undefined} />)}
      </span>
    </span>
  );
}

function BudgetHint({ budget }: { budget: StatusDto['budget'] }) {
  const cls = budget.committedUsd >= budget.capUsd ? 'warn-text' : budget.overTarget || budget.overrun ? 'warn-text' : 'meta';
  return (
    <span className={cls} title={`Cíl ${usd(budget.targetUsd)}, strop ${usd(budget.capUsd)} (den ${budget.day}, Europe/Prague)`}>
      Dnes {usd(budget.committedUsd)} z {usd(budget.capUsd)}{budget.overTarget ? ' · nad cílem' : ''}
    </span>
  );
}
