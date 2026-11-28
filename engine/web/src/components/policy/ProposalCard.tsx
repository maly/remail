import { useState } from 'react';
import type { ApplyProblem, CalibrationProposalDto } from '../../../../src/types.ts';
import { formatDateTime } from '@/lib/format';
import { WordDiff } from './Diff';
import { DOC_LABEL, DOC_OF, PROPOSAL_STATUS, problemText } from './labels';

export interface ProposalActions {
  accept(id: number): void;
  unaccept(id: number): void;
  edit(id: number, text: string): Promise<boolean>;
  reject(id: number, reason: string): Promise<boolean>;
  rebase(id: number): void;
  showFeedback(id: number): void;
}

/** One proposal of the analyst: target document, reasoning, the exact diff and the reader's decision. */
export function ProposalCard({ p, problems, error, busy, actions, appliedLabel, baseCreatedAt }: {
  p: CalibrationProposalDto; problems: ApplyProblem[]; error: string | null; busy: boolean; actions: ProposalActions;
  appliedLabel?: string;
  baseCreatedAt?: number;                   // when the base version was created: shown instead of its technical label
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'reject'>('view');
  const current = p.edited ?? p.proposed;
  const [draft, setDraft] = useState(current);
  const [reason, setReason] = useState('');
  const open = p.status === 'pending' || p.status === 'accepted';
  const draftOk = draft.trim() !== '' && draft !== p.original && draft !== current;

  const startEdit = () => { setDraft(current); setMode('edit'); };
  const save = async () => { if (draftOk && await actions.edit(p.id, draft)) setMode('view'); };
  const reject = async () => { if (await actions.reject(p.id, reason.trim())) { setMode('view'); setReason(''); } };

  return (
    <article id={`policy-proposal-${p.id}`} className={`pol-card${p.status === 'accepted' ? ' accepted' : ''}${!open ? ' decided' : ''}`}
      aria-labelledby={`policy-proposal-${p.id}-title`} data-testid={`proposal-${p.id}`}>
      <div className="pol-card-head">
        <span className="eyebrow">{DOC_LABEL[p.doc]} · návrh #{p.id}</span>
        <span className="pol-badges">
          {p.stale && open && <span className="pol-badge warn">Zastaralý</span>}
          <span className={`pol-badge ${p.status}`}>{PROPOSAL_STATUS[p.status]}</span>
        </span>
      </div>
      <h3 id={`policy-proposal-${p.id}-title`}>{p.title}</h3>
      <p className="pol-text">{p.rationale}</p>
      <p className="meta pol-base" title={p.baseVersion.label}>
        Vychází z verze {baseCreatedAt !== undefined ? `ze ${formatDateTime(baseCreatedAt)}` : p.baseVersion.label}.
      </p>
      <div className="row pol-refs">
        <span>Zpětná vazba:</span>
        {p.feedbackIds.map((id) => (
          <button key={id} type="button" className="chip" onClick={() => actions.showFeedback(id)} title="Zobrazit zpětnou vazbu">#{id}</button>
        ))}
      </div>
      {p.stale && open && (
        <p className="pol-note warn">
          Návrh vychází z verze {baseCreatedAt !== undefined ? `ze ${formatDateTime(baseCreatedAt)}` : p.baseVersion.label}, aktivní je ale novější verze {DOC_OF[p.doc]}. Před aplikací ho převeďte na aktuální verzi.
        </p>
      )}
      {mode === 'edit' ? (
        <div className="pol-edit">
          <label className="pol-label" htmlFor={`policy-edit-${p.id}`}>Navrhované znění</label>
          <textarea id={`policy-edit-${p.id}`} className="pol-textarea" value={draft} rows={Math.min(14, Math.max(4, draft.split('\n').length + 1))}
            onChange={(e) => setDraft(e.target.value)} />
          <WordDiff original={p.original} proposed={draft} label="Náhled změny" />
          {draft === p.original && <p className="pol-note warn">Znění je shodné s původním textem.</p>}
          <div className="pol-actions">
            <button type="button" className="primary" disabled={!draftOk || busy} onClick={() => void save()}>Uložit úpravu</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>Zrušit</button>
          </div>
        </div>
      ) : (
        <>
          <WordDiff original={p.original} proposed={current} />
          {p.edited !== null && <p className="meta">Znění jste upravili; analytik původně navrhl jinou podobu.</p>}
        </>
      )}
      <dl className="pol-dl">
        <dt>Očekávaný přínos</dt><dd>{p.benefit || '–'}</dd>
        <dt>Možné nežádoucí důsledky</dt><dd>{p.risks || '–'}</dd>
        {p.status === 'rejected' && <><dt>Důvod zamítnutí</dt><dd>{p.rejectReason ?? 'neuveden'}</dd></>}
        {p.status === 'applied' && <><dt>Aplikováno</dt><dd>{appliedLabel ? `verze ${appliedLabel}` : 'nová verze'}{p.decidedAt ? `, ${formatDateTime(p.decidedAt)}` : ''}</dd></>}
        {p.status === 'rejected' && p.decidedAt && <><dt>Rozhodnuto</dt><dd>{formatDateTime(p.decidedAt)}</dd></>}
      </dl>
      {problems.length > 0 && (
        <ul className="pol-problems" role="alert" aria-label="Problémy při aplikaci">
          {problems.map((x, k) => <li key={k}>{problemText(x)}</li>)}
        </ul>
      )}
      {error && <p className="warn-text" role="alert">{error}</p>}
      {mode === 'reject' && (
        <div className="pol-edit">
          <label className="pol-label" htmlFor={`policy-reject-${p.id}`}>Důvod zamítnutí (nepovinný)</label>
          <textarea id={`policy-reject-${p.id}`} className="pol-textarea" rows={2} value={reason} maxLength={1000}
            onChange={(e) => setReason(e.target.value)} placeholder="Proč návrh nepoužít – analytik ho už znovu nepředloží." />
          <div className="pol-actions">
            <button type="button" className="primary danger" disabled={busy} onClick={() => void reject()}>Zamítnout návrh</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>Zrušit</button>
          </div>
        </div>
      )}
      {open && mode === 'view' && (
        <div className="pol-actions">
          {p.status === 'pending'
            ? <button type="button" className="secondary" disabled={busy} onClick={() => actions.accept(p.id)}>Přijmout</button>
            : <button type="button" className="secondary" disabled={busy} onClick={() => actions.unaccept(p.id)}>Zrušit přijetí</button>}
          <button type="button" className="secondary" disabled={busy} onClick={startEdit}>Upravit</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setMode('reject')}>Zamítnout</button>
          {p.stale && <button type="button" className="secondary" disabled={busy} onClick={() => actions.rebase(p.id)}>Převést na aktuální verzi</button>}
          {busy && <span className="meta" role="status"><span className="spin" aria-hidden="true" />Ukládám…</span>}
        </div>
      )}
    </article>
  );
}
