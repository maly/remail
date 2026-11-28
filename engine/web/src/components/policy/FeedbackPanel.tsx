import type { CalibrationFeedbackDto, CalibrationProposalDto, FeedbackState, PolicyVersionRef } from '../../../../src/types.ts';
import { formatDateTime } from '@/lib/format';
import { CONCLUSION, FEEDBACK_STATE, FEEDBACK_TYPE, PROPOSAL_STATUS } from './labels';

const STATES: FeedbackState[] = ['unanalyzed', 'analyzed', 'closed'];

/** The reader's feedback with its lifecycle (unanalyzed / analyzed / closed), the analyst's verdict and linked proposals. */
export function FeedbackPanel({ feedback, proposals, activeIds, filter, onFilter, busy, errors, onConfirm, onReopen, onProposal }: {
  feedback: CalibrationFeedbackDto[]; proposals: CalibrationProposalDto[]; activeIds: ReadonlySet<number>;
  filter: FeedbackState; onFilter(s: FeedbackState): void; busy: ReadonlySet<string>; errors: ReadonlyMap<string, string>;
  onConfirm(id: number): void; onReopen(id: number): void; onProposal(id: number): void;
}) {
  const counts = Object.fromEntries(STATES.map((s) => [s, feedback.filter((f) => f.state === s).length])) as Record<FeedbackState, number>;
  const shown = feedback.filter((f) => f.state === filter);
  const byId = new Map(proposals.map((p) => [p.id, p]));
  return (
    <div className="pol-feedback">
      <div className="pol-filter" role="group" aria-label="Stav zpětné vazby">
        {STATES.map((s) => (
          <button key={s} type="button" aria-pressed={filter === s} onClick={() => onFilter(s)}>{FEEDBACK_STATE[s]} ({counts[s]})</button>
        ))}
      </div>
      {shown.length === 0 ? <p className="empty-sec">Žádná zpětná vazba v tomto stavu.</p> : (
        <ul className="pol-fb-list">
          {shown.map((f) => {
            const key = `f:${f.id}`;
            const v = f.verdict;
            const unconfirmedNoChange = v?.conclusion === 'no_change' && v.confirmedAt === null && f.state === 'analyzed';
            return (
              <li key={f.id} id={`policy-feedback-${f.id}`} className="pol-fb" data-testid={`feedback-${f.id}`}>
                <div className="row">
                  <span className={`pol-badge type-${f.type}`}>{FEEDBACK_TYPE[f.type]}</span>
                  <span>#{f.id}</span>
                  <span>{f.editionLabel} vydání{f.publishedAt !== null ? ` ${formatDateTime(f.publishedAt)}` : ''}</span>
                  <span>zadáno {formatDateTime(f.createdAt)}</span>
                </div>
                <p className="pol-fb-subject">
                  {f.itemTitle !== null ? <>Položka{f.itemNo !== null ? ` #${f.itemNo}` : ''}: {f.itemTitle}</>
                    : f.sourceSubject !== null ? <>Zdroj: {f.sourceSubject}</> : f.sourceRef ?? f.itemId ?? '–'}
                </p>
                {f.comment && <blockquote className="pol-comment">{f.comment}</blockquote>}
                <p className="meta">
                  Vydání sestaveno s verzemi: <VersionNote v={f.profileVersion} activeIds={activeIds} /> · <VersionNote v={f.promptVersion} activeIds={activeIds} />
                </p>
                {v ? (
                  <div className={`pol-verdict ${v.conclusion}`}>
                    <strong>{CONCLUSION[v.conclusion]}</strong>{v.confirmedAt !== null ? ' (potvrzeno)' : ''} – {v.reason}
                    <span className="meta"> · analýza #{v.runId}</span>
                  </div>
                ) : <p className="meta">Zatím bez verdiktu analýzy.</p>}
                {f.proposalIds.length > 0 && (
                  <div className="row pol-refs">
                    <span>Návrhy:</span>
                    {f.proposalIds.map((id) => (
                      <button key={id} type="button" className="chip" onClick={() => onProposal(id)}>
                        #{id}{byId.get(id) ? ` · ${PROPOSAL_STATUS[byId.get(id)!.status]}` : ''}
                      </button>
                    ))}
                  </div>
                )}
                {errors.get(key) && <p className="warn-text" role="alert">{errors.get(key)}</p>}
                {(unconfirmedNoChange || (f.state === 'analyzed' && v)) && (
                  <div className="pol-actions">
                    {unconfirmedNoChange && (
                      <button type="button" className="secondary" disabled={busy.has(key)} onClick={() => onConfirm(f.id)}>Potvrdit Bez změny</button>
                    )}
                    <button type="button" className="secondary" disabled={busy.has(key)} onClick={() => onReopen(f.id)}
                      title="Zrušit verdikt; podnět se zařadí do další analýzy">Nesouhlasím – analyzovat znovu</button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function VersionNote({ v, activeIds }: { v: PolicyVersionRef | null; activeIds: ReadonlySet<number> }) {
  if (!v) return <span>neznámá verze</span>;
  return <span>{v.label}{activeIds.has(v.id) ? '' : <span className="warn-text"> (dnes platí novější)</span>}</span>;
}
