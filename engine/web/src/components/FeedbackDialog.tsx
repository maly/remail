import { useState, type FormEvent } from 'react';
import type { FeedbackType } from '../../../src/types.ts';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from './ui/dialog';
import { Button } from './ui/button';
import { Textarea } from './ui/textarea';
import { UnsubscribeOffer, type UnsubscribeApi } from './Unsubscribe';

// editionId is captured when the dialog opens, so a newly published edition can never become the target.
export type FeedbackTarget =
  | { type: 'missing'; editionId: number; sourceRef: string; label: string }
  | { type: Exclude<FeedbackType, 'missing'>; editionId: number; itemId: string; label: string };

export const FEEDBACK_LABELS: Record<FeedbackType, { title: string; hint: string }> = {
  missing: { title: 'Chybí', hint: 'Hodnotné sdělení z této zprávy se do vydání nedostalo.' },
  underrated: { title: 'Podhodnoceno', hint: 'Sdělení dostalo nedostatečnou pozornost.' },
  overrated: { title: 'Nadhodnoceno', hint: 'Sdělení dostalo nepřiměřenou pozornost.' },
  factual_error: { title: 'Faktická chyba', hint: 'Nepřesnost, chybná interpretace nebo domyšlená skutečnost.' },
};

// unsubscribe (V0.2 "Odhlášení newsletteru"): offered only with the negative feedback "Nadhodnoceno"; independent of submitting.
export function FeedbackDialog({ target, onClose, onSubmit, unsubscribe }: {
  target: FeedbackTarget | null; onClose(): void; onSubmit(t: FeedbackTarget, comment: string): Promise<void>; unsubscribe?: UnsubscribeApi;
}) {
  return (
    <Dialog open={target !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      {target && <FeedbackForm key={`${target.editionId}:${target.type}:${'itemId' in target ? target.itemId : target.sourceRef}`} target={target} onSubmit={onSubmit} onClose={onClose} unsubscribe={unsubscribe} />}
    </Dialog>
  );
}

function FeedbackForm({ target, onSubmit, onClose, unsubscribe }:
  { target: FeedbackTarget; onSubmit(t: FeedbackTarget, c: string): Promise<void>; onClose(): void; unsubscribe?: UnsubscribeApi }) {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const meta = FEEDBACK_LABELS[target.type];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try { await onSubmit(target, comment.trim()); onClose(); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  return (
    <DialogContent>
      <form onSubmit={submit} className="grid gap-3">
        <DialogTitle>{meta.title}</DialogTitle>
        <DialogDescription>{meta.hint} <span className="block mt-1">{target.label}</span></DialogDescription>
        <label className="grid gap-1 text-sm">
          <span>Komentář (nepovinný)</span>
          <Textarea value={comment} maxLength={2000} onChange={(e) => setComment(e.target.value)} name="comment" />
        </label>
        <p className="meta m-0">Vydání se tím nezmění. Podnět se vyhodnotí při kalibraci redakce v Nastavení.</p>
        {error && <p className="warn-text m-0 text-sm">Uložení selhalo: {error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Zrušit</Button>
          <Button type="submit" disabled={busy}>{busy ? 'Ukládám…' : 'Odeslat'}</Button>
        </DialogFooter>
      </form>
      {unsubscribe && target.type === 'overrated' && (
        <UnsubscribeOffer api={unsubscribe} editionId={target.editionId} itemId={target.itemId} />
      )}
    </DialogContent>
  );
}
