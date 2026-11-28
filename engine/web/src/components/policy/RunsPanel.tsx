import type { CalibrationRunDto } from '../../../../src/types.ts';
import { formatDateTime, plural } from '@/lib/format';
import { RUN_STATUS, cost, runError, seconds, tokens } from './labels';

/** Past analyses: what they saw, what they concluded, what they cost. */
export function RunsPanel({ runs, onProposal }: { runs: CalibrationRunDto[]; onProposal(id: number): void }) {
  if (runs.length === 0) return <p className="empty-sec">Zatím neproběhla žádná analýza.</p>;
  return (
    <ul className="pol-runs">
      {runs.map((r) => (
        <li key={r.id} className={`pol-run ${r.status}`} data-testid={`run-${r.id}`}>
          <div className="row">
            <strong className="pol-run-title">Analýza #{r.id}</strong>
            <span className={`pol-badge run-${r.status}`}>{r.status === 'running' && <span className="spin" aria-hidden="true" />}{RUN_STATUS[r.status]}</span>
            <span>{formatDateTime(r.createdAt)}</span>
            <span>{plural(r.feedbackIds.length, 'podnět', 'podněty', 'podnětů')}</span>
            <span>{plural(r.proposalIds.length, 'návrh', 'návrhy', 'návrhů')}</span>
          </div>
          {r.status === 'failed' && <p className="warn-text">Analýza selhala: {runError(r.error)}.</p>}
          {r.summary && <p className="pol-text">{r.summary}</p>}
          {r.proposalIds.length > 0 && (
            <div className="row pol-refs">
              <span>Návrhy:</span>
              {r.proposalIds.map((id) => <button key={id} type="button" className="chip" onClick={() => onProposal(id)}>#{id}</button>)}
            </div>
          )}
          {r.discarded.length > 0 && (
            <details className="pol-discarded">
              <summary>Zahozené návrhy ({r.discarded.length})</summary>
              <ul>{r.discarded.map((d, k) => <li key={k}><strong>{d.title}</strong> – {d.reason}</li>)}</ul>
            </details>
          )}
          <dl className="pol-facts">
            <div><dt>Verze</dt><dd>{r.profileVersion.label} · {r.promptVersion.label}</dd></div>
            <div><dt>Feedbacky</dt><dd>{r.feedbackIds.map((id) => `#${id}`).join(', ') || '–'}</dd></div>
            <div><dt>Model</dt><dd>{r.model ?? '–'}</dd></div>
            <div><dt>Cena</dt><dd>{cost(r.costUsd)}</dd></div>
            <div><dt>Latence</dt><dd>{seconds(r.latencyMs)}</dd></div>
            <div><dt>Tokeny</dt><dd>{tokens(r.inputTokens)} vstup · {tokens(r.outputTokens)} výstup</dd></div>
            <div><dt>Prompt analytika</dt><dd>{r.analystPrompt}</dd></div>
          </dl>
        </li>
      ))}
    </ul>
  );
}
