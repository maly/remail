import { useState } from 'react';
import type { PolicyDoc, PolicyOverviewDto, PolicyVersionDto } from '../../../../src/types.ts';
import { formatDateTime } from '@/lib/format';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle,
} from '../ui/alert-dialog';
import { LineDiff } from './Diff';
import { DOC_ACC, DOC_LABEL, DOC_OF, originText } from './labels';

type Shown = { id: number; mode: 'text' | 'diff' } | null;

/** Profile and editor prompt: the active wording, the history of versions with their origin, any version, a line diff
 * against its predecessor and "revert" (a new version with the old wording, after a confirmation). */
export function DocumentsPanel({ data, texts, loadText, busy, errors, onRevert }: {
  data: PolicyOverviewDto; texts: ReadonlyMap<number, string>; loadText(id: number): void;
  busy: ReadonlySet<string>; errors: ReadonlyMap<string, string>; onRevert(id: number): void;
}) {
  const [doc, setDoc] = useState<PolicyDoc>('profile');
  const [shown, setShown] = useState<Shown>(null);
  const [confirm, setConfirm] = useState<PolicyVersionDto | null>(null);
  const active = data.active[doc];
  const history = data.versions.filter((v) => v.doc === doc);
  const labelOf = (id: number) => data.versions.find((v) => v.id === id)?.label;

  const show = (v: PolicyVersionDto, mode: 'text' | 'diff') => {
    if (shown?.id === v.id && shown.mode === mode) { setShown(null); return; }
    setShown({ id: v.id, mode });
    loadText(v.id);
    if (mode === 'diff' && v.parentId !== null) loadText(v.parentId);
  };

  return (
    <div className="pol-docs">
      <div className="pol-filter" role="group" aria-label="Dokument">
        {(['profile', 'prompt'] as const).map((d) => (
          <button key={d} type="button" aria-pressed={doc === d} onClick={() => { setDoc(d); setShown(null); }}>{DOC_LABEL[d]}</button>
        ))}
      </div>
      <section className="pol-current" aria-label={`Aktuální znění ${DOC_OF[doc]}`}>
        <div className="row">
          <strong>Aktuální verze {active.label}</strong>
          <span>{formatDateTime(active.createdAt)}</span>
          <span>{originText(active, labelOf)}</span>
        </div>
        <details className="pol-doc-text" open>
          <summary>Úplné znění</summary>
          <pre className="panel-pre">{active.text}</pre>
        </details>
      </section>
      <h3 className="pol-h3">Historie verzí</h3>
      <ol className="pol-versions">
        {history.map((v) => {
          const key = `v:${v.id}`;
          const text = texts.get(v.id);
          const parentText = v.parentId !== null ? texts.get(v.parentId) : undefined;
          return (
            <li key={v.id} className={`pol-version${v.active ? ' active' : ''}`} data-testid={`version-${v.id}`}>
              <div className="row">
                <strong>{v.label}</strong>
                {v.active && <span className="pol-badge accepted">Aktivní</span>}
                <span>{formatDateTime(v.createdAt)}</span>
                <span>{originText(v, labelOf)}</span>
                {v.parentId !== null && <span>předchozí: {labelOf(v.parentId) ?? `#${v.parentId}`}</span>}
                {v.feedbackIds.length > 0 && <span>zpětná vazba {v.feedbackIds.map((id) => `#${id}`).join(', ')}</span>}
              </div>
              <div className="pol-actions">
                <button type="button" className="link-btn" aria-expanded={shown?.id === v.id && shown.mode === 'text'} onClick={() => show(v, 'text')}>
                  Zobrazit znění
                </button>
                {v.parentId !== null && (
                  <button type="button" className="link-btn" aria-expanded={shown?.id === v.id && shown.mode === 'diff'} onClick={() => show(v, 'diff')}>
                    Rozdíl oproti předchozí
                  </button>
                )}
                {v.revertable && (
                  <button type="button" className="link-btn" disabled={busy.has(key)} onClick={() => setConfirm(v)}>Vrátit k této verzi</button>
                )}
              </div>
              {errors.get(key) && <p className="warn-text" role="alert">{errors.get(key)}</p>}
              {shown?.id === v.id && (shown.mode === 'text'
                ? (text !== undefined ? <pre className="panel-pre">{text}</pre> : <p className="meta"><span className="spin" aria-hidden="true" />Načítám…</p>)
                : (text !== undefined && parentText !== undefined
                  ? <LineDiff before={parentText} after={text} label={`Rozdíl ${labelOf(v.parentId!) ?? ''} → ${v.label}`} />
                  : <p className="meta"><span className="spin" aria-hidden="true" />Načítám…</p>))}
            </li>
          );
        })}
      </ol>
      <AlertDialog open={confirm !== null} onOpenChange={(o) => { if (!o) setConfirm(null); }}>
        {confirm && (
          <AlertDialogContent>
            <AlertDialogTitle>Vrátit {DOC_ACC[confirm.doc]} k verzi {confirm.label}?</AlertDialogTitle>
            <AlertDialogDescription>
              Vznikne nová verze {DOC_OF[confirm.doc]} se zněním verze {confirm.label}; historie zůstane zachovaná. Použije se od příštího
              vydání. Nerozhodnuté návrhy nad dnešní verzí {data.active[confirm.doc].label} se stanou zastaralými.
            </AlertDialogDescription>
            <AlertDialogFooter>
              <AlertDialogCancel>Zrušit</AlertDialogCancel>
              <AlertDialogAction onClick={() => onRevert(confirm.id)}>Vrátit k verzi {confirm.label}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </div>
  );
}
