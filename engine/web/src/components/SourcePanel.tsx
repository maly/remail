import { useEffect, useRef, useState } from 'react';
import type { SourceDetailDto } from '../../../src/types.ts';
import type { Api } from '@/api';
import { formatDateTime } from '@/lib/format';
import { LINK_REL, safeGmailHref } from '@/lib/safe';
import { segsToPlain } from '@/lib/segments';
import { MarkedText, RichText } from './RichText';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './ui/sheet';

/** Where a source is read from: a visible edition, or a saved item ("Uloženo na později", also after the edition expired). */
export type SourceTarget =
  | { kind: 'edition'; editionId: number; ref: string }
  | { kind: 'saved'; editionId: number; itemId: string; ref: string };

const loadSource = (api: Api, t: SourceTarget) =>
  t.kind === 'edition' ? api.source(t.editionId, t.ref) : api.savedSource(t.editionId, t.itemId, t.ref);

/** Slide-in source panel (K3/4 #panel): masked original with safe links, the snippet highlighted, Gmail link.
 * "Chybí něco?" (feedback on the edition) only inside a visible edition. */
export function SourcePanel({ api, target, onClose, onMissing }: {
  api: Api; target: SourceTarget | null; onClose(): void; onMissing(ref: string, label: string): void;
}) {
  return (
    <Sheet open={target !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      {target && <SheetContent aria-describedby={undefined}>
        <Body api={api} target={target} onMissing={target.kind === 'edition' ? onMissing : null} />
      </SheetContent>}
    </Sheet>
  );
}

function Body({ api, target, onMissing }: { api: Api; target: SourceTarget; onMissing: ((ref: string, label: string) => void) | null }) {
  const sourceRef = target.ref;
  const loadKey = JSON.stringify(target);
  const [d, setD] = useState<SourceDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let live = true;
    setD(null);
    setError(null);
    loadSource(api, JSON.parse(loadKey) as SourceTarget).then((x) => { if (live) setD(x); }, (e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [api, loadKey]);
  useEffect(() => {
    preRef.current?.querySelector('mark')?.scrollIntoView?.({ block: 'center' });
  }, [d]);
  const isSnippet = /\.\d+$/.test(sourceRef);
  if (error) return <><SheetTitle>Zdroj {sourceRef}</SheetTitle><p className="warn-text">Zdroj se nepodařilo načíst: {error}</p></>;
  if (!d) return <><SheetTitle>Zdroj {sourceRef}</SheetTitle><p className="meta"><span className="spin" />Načítám…</p></>;
  const subject = segsToPlain(d.subjectSegs).trim();
  const gmail = safeGmailHref(d.gmailUrl);
  return (
    <div data-testid="source-panel">
      <div className="eyebrow">{isSnippet ? `Úsek ${d.ref} zprávy #${d.n}` : `Zdroj ${d.ref}`}</div>
      <SheetTitle>{subject ? <RichText segs={d.subjectSegs} /> : '(bez předmětu)'}</SheetTitle>
      <SheetDescription>{formatDateTime(d.receivedAt)} · {d.account} · {d.from}</SheetDescription>
      <div className="row mt-2">
        {gmail && <a className="lnk" href={gmail} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer">Otevřít originál v Gmailu</a>}
        {onMissing && <button type="button" className="link-btn" onClick={() => onMissing(d.ref, `${d.ref} · ${subject || '(bez předmětu)'}`)}>Chybí něco?</button>}
      </div>
      {isSnippet && d.range && <p className="meta mt-2 mb-0">Zvýrazněný úsek je část zprávy, kterou redaktor dostal jako {d.ref}.</p>}
      <pre className="panel-pre" ref={preRef}><MarkedText segs={d.body} range={d.range} /></pre>
    </div>
  );
}
