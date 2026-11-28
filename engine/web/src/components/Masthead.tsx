import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { EditionListItem, EditionView } from '../../../src/types.ts';
import { editionHeadline, formatDateTime, formatShort, plural } from '@/lib/format';

export function Masthead({ view, editions, currentId, onSelect, children }: {
  view: EditionView | null; editions: EditionListItem[]; currentId: number | null; onSelect(id: number): void;
  children?: ReactNode;
}) {
  return (
    <header className="mast">
      <MastTop link={{ href: '#/nastaveni', label: 'Nastavení' }} />
      {view ? (
        <>
          {/* The headline already names the edition ("… · ranní vydání"); the label carries the paper's tagline instead. */}
          <div className="eyebrow">Osobní redaktor pošty{view.trigger === 'adhoc' ? ' · vydání na vyžádání' : ''}</div>
          <h1>{editionHeadline(view.publishedAt, view.label)}</h1>
          <div className="meta">
            Uzávěrka {formatDateTime(view.publishedAt)} · {plural(view.messageCount, 'zpráva', 'zprávy', 'zpráv')}{' '}
            {view.accounts.length === 1 ? 'z 1 schránky' : `z ${view.accounts.length} schránek`}
          </div>
          <IncompleteNotice view={view} />
        </>
      ) : (
        <>
          <div className="eyebrow">Osobní redaktor pošty</div>
          <h1>Bez vydání</h1>
        </>
      )}
      <EditionNav editions={editions} currentId={currentId} onSelect={onSelect} />
      {children}
    </header>
  );
}

/** Brand and the one navigation link of the header (editions ↔ settings). */
export function MastTop({ link }: { link: { href: string; label: string } }) {
  return (
    <div className="mast-top">
      <div className="brand">Re<span>Mail</span></div>
      <a className="mast-link" href={link.href}>{link.label}</a>
    </div>
  );
}

export function IncompleteNotice({ view }: { view: EditionView }) {
  if (view.incompleteAccounts.length === 0 && view.unavailableCount === 0) return null;
  // One sentence about the edition; the account's current state and "Znovu autorizovat" live in the status bar only.
  const accounts = view.incompleteAccounts.map((a) => a.account);
  return (
    <div className="notice" role="note" data-testid="incomplete"
      title={view.incompleteAccounts.map((a) => `${a.account}: ${a.reason}`).join('\n') || undefined}>
      <strong>Neúplné vydání.</strong>{' '}
      {accounts.length > 0 && <span>Chybí pošta ze {accounts.length === 1 ? 'schránky' : 'schránek'} {accounts.join(', ')}. </span>}
      {view.unavailableCount > 0 && (
        <span>{plural(view.unavailableCount, 'zprávu', 'zprávy', 'zpráv')} se nepodařilo načíst, přijde v dalším vydání.</span>
      )}
    </div>
  );
}

/** Chronological navigation among the non-expired editions (the server lists only those within EDITION_TTL_H). */
export function EditionNav({ editions, currentId, onSelect }: {
  editions: EditionListItem[]; currentId: number | null; onSelect(id: number): void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  // On narrow screens the list is a horizontal strip; keep the current edition in view (no-op when it fits).
  // Re-run on resize too: the strip's final width is known only after layout settles.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const reveal = () => {
      const cur = list.querySelector<HTMLElement>('[aria-current="true"]');
      if (!cur) return;
      const l = list.getBoundingClientRect(), c = cur.getBoundingClientRect();
      if (c.right > l.right) list.scrollLeft += c.right - l.right;
      else if (c.left < l.left) list.scrollLeft -= l.left - c.left;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(reveal);
    ro.observe(list);
    return () => ro.disconnect();
  }, [currentId, editions]);
  if (editions.length === 0) return null;
  const chrono = [...editions].sort((a, b) => a.publishedAt - b.publishedAt || a.id - b.id);
  const i = chrono.findIndex((e) => e.id === currentId);
  const older = i > 0 ? chrono[i - 1] : null;
  const newer = i >= 0 && i < chrono.length - 1 ? chrono[i + 1] : null;
  return (
    <nav className="ednav" aria-label="Vydání za posledních 72 hodin">
      <button type="button" className="link-btn" disabled={!older} onClick={() => older && onSelect(older.id)}>← Starší</button>
      <div className="list" ref={listRef}>
        {chrono.map((e) => (
          <button key={e.id} type="button" aria-current={e.id === currentId} onClick={() => onSelect(e.id)}
            title={`${plural(e.messageCount, 'zpráva', 'zprávy', 'zpráv')}${e.incomplete ? ' · neúplné' : ''}`}>
            {formatShort(e.publishedAt)} {e.label}{e.incomplete ? ' ⚠' : ''}
          </button>
        ))}
      </div>
      <button type="button" className="link-btn" disabled={!newer} onClick={() => newer && onSelect(newer.id)}>Novější →</button>
    </nav>
  );
}
