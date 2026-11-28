import { useEffect, useState, type ReactNode } from 'react';
import type { DoneStateDto, EditionView as EditionViewDto, FeedbackType, ResearchStatus, ViewItem, ViewSource } from '../../../src/types.ts';
import { SECTION_ORDER, SECTION_TITLES } from '@/lib/format';
import { DoneButton, DoneState, type DoneControl } from './Done';
import { ExplainSection } from './Explain';
import { LinkScopeContext, RichText, SafeLink } from './RichText';
import { segsToPlain } from '@/lib/segments';

export type ItemFeedbackType = Exclude<FeedbackType, 'missing'>;
export const ITEM_FEEDBACK: Array<{ type: ItemFeedbackType; label: string }> = [
  { type: 'underrated', label: 'Podhodnoceno' },
  { type: 'overrated', label: 'Nadhodnoceno' },
  { type: 'factual_error', label: 'Faktická chyba' },
];

/** Identity of a saved item ("Uloženo na později") and of its research: the edition and the item id inside it. */
export const savedKey = (editionId: number, itemId: string) => `${editionId}/${itemId}`;

export interface EditionHandlers {
  onSource(ref: string): void;
  onItemFeedback(item: ViewItem, type: ItemFeedbackType): void;
  given: ReadonlySet<string>; // `${type}:${itemId|sourceRef}`
  saved: ReadonlySet<string>; // savedKey(editionId, itemId)
  onToggleSave(editionId: number, item: ViewItem): void;
  research: ReadonlyMap<string, ResearchStatus>; // savedKey → status of the item's research (V0.2 "Zjisti víc")
  onResearch(editionId: number, item: ViewItem): void;
  // V0.2 "Vyřízeno": active operations of the shown edition by item id. A handled item leaves its section and is listed by
  // its title in "Vyřízeno (N)" at the end of the edition (V0.2 "Přehled vyřízených položek").
  done?: {
    states: ReadonlyMap<string, DoneStateDto>;
    pending: ReadonlySet<string>;
    onDone(editionId: number, item: ViewItem): void;
    onUndo(editionId: number, item: ViewItem): void;
    recent?: ReadonlySet<string>;           // handled in this session: a one-line marker stays in place with "Vrátit"
  };
}

export function EditionView({ view, ...h }: { view: EditionViewDto } & EditionHandlers) {
  // Four sections, always in the agreed order, whatever order the payload uses.
  const byKey = new Map(view.sections.map((s) => [s.key, s]));
  const isDone = (it: ViewItem) => h.done?.states.get(it.id)?.status === 'done';
  // Handled items in the order of the edition (sections in the agreed order, items in their own order).
  const handled = SECTION_ORDER.flatMap((key) => (byKey.get(key)?.items ?? []).filter(isDone));
  return (
    <div>
      {SECTION_ORDER.map((key) => {
        const s = byKey.get(key);
        return <Section key={key} sectionKey={key} title={s?.title || SECTION_TITLES[key]} items={s?.items ?? []} editionId={view.buildId}
          isDone={isDone} {...h} />;
      })}
      {handled.length > 0 && <DoneSection items={handled} editionId={view.buildId} {...h} />}
    </div>
  );
}

// The full editorial item of an edition with all its actions (in a section, or expanded in "Vyřízeno").
function EditionItem({ item, editionId, anchor, onSource, onItemFeedback, given, saved, onToggleSave, research, onResearch, done }:
  { item: ViewItem; editionId: number; anchor: boolean } & EditionHandlers) {
  const control: DoneControl | undefined = done && {
    state: done.states.get(item.id) ?? null, pending: done.pending.has(item.id),
    onDone: () => done.onDone(editionId, item), onUndo: () => done.onUndo(editionId, item),
  };
  return (
    <Item item={item} editionId={editionId} anchor={anchor} onSource={onSource} saved={saved.has(savedKey(editionId, item.id))}
      onToggleSave={() => onToggleSave(editionId, item)} feedback={{ given, onItemFeedback }}
      research={{ status: research.get(savedKey(editionId, item.id)) ?? null, onOpen: () => onResearch(editionId, item) }}
      done={control} />
  );
}

function Section({ sectionKey, title, items, editionId, isDone, ...h }:
  { sectionKey: string; title: string; items: ViewItem[]; editionId: number; isDone(it: ViewItem): boolean } & EditionHandlers) {
  // A handled item leaves its section (only after every source was archived) and is listed in "Vyřízeno (N)".
  // An item handled in this session leaves a one-line marker in its place, so the reader keeps their place and can revert.
  const recent = h.done?.recent;
  const shown = items.filter((it) => !isDone(it) || recent?.has(it.id));
  return (
    <section className="sec" data-section={sectionKey} aria-label={title}>
      <h2>{title}</h2>
      {shown.length === 0 ? <div className="empty-sec">{items.length === 0 ? 'Nic.' : 'Vše vyřízeno.'}</div> : shown.map((it) => (
        isDone(it) && h.done
          ? <DoneMarker key={it.id} item={it} pending={h.done.pending.has(it.id)} onUndo={() => h.done?.onUndo(editionId, it)} />
          : <EditionItem key={it.id} item={it} editionId={editionId} anchor {...h} />
      ))}
    </section>
  );
}

// The place of an item handled in this session: its title and "Vrátit" (focus moves here after the click).
function DoneMarker({ item, pending, onUndo }: { item: ViewItem; pending: boolean; onUndo(): void }) {
  return (
    <div className="done-marker" role="status" data-done-marker={item.id}>
      <span><strong>Vyřízeno:</strong> {segsToPlain(item.title)} · e-maily archivované v Gmailu</span>
      {/* Not disabled while the request runs: focus moves here right after the click; runDone ignores repeats. */}
      <button type="button" className="link-btn" aria-busy={pending} onClick={onUndo}>Vrátit</button>
    </div>
  );
}

// V0.2 "Přehled vyřízených položek": titles only, compact and muted; a click on a title expands the original item, whose
// handled state offers "Zrušit vyřízení". Derived from the done states, so it follows every mark / undo immediately.
function DoneSection({ items, editionId, ...h }: { items: ViewItem[]; editionId: number } & EditionHandlers) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpen((o) => {
    const n = new Set(o);
    if (!n.delete(id)) n.add(id);
    return n;
  });
  const title = `Vyřízeno (${items.length})`;
  return (
    <section className="sec done-sec" data-section="vyrizeno" aria-label={title}>
      <h2>{title}</h2>
      <ul className="done-list">
        {items.map((it) => {
          const expanded = open.has(it.id);
          return (
            <li key={it.id}>
              <button type="button" className="done-title" aria-expanded={expanded} onClick={() => toggle(it.id)}>
                {segsToPlain(it.title)}
              </button>
              {expanded && <EditionItem item={it} editionId={editionId} anchor={false} {...h} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** One editorial item, shared by the edition and the "Uloženo na později" collection. Feedback exists only inside an edition;
 * `anchor` gives the DOM id used by "go to item" (only one per edition view, never in the collection). */
export function Item({ item, editionId, onSource, saved, onToggleSave, feedback, anchor = false, eyebrow, research, done }: {
  item: ViewItem; editionId?: number; onSource(ref: string): void; saved: boolean; onToggleSave(): void;
  feedback?: Pick<EditionHandlers, 'given' | 'onItemFeedback'>; anchor?: boolean; eyebrow?: ReactNode;
  research?: { status: ResearchStatus | null; onOpen(): void };
  done?: DoneControl;                       // only inside an edition
}) {
  const hasDetail = item.detail.some((s) => s.t === 'link' || s.v.trim() !== '');
  const scope = editionId === undefined ? null : { editionId, itemId: item.id };
  return (
    <LinkScopeContext.Provider value={scope}>
    <article className={done?.state?.status === 'done' ? 'item is-done' : 'item'} id={anchor ? `item-${item.id}` : undefined}
      data-item={item.id}>
      {eyebrow}
      <div className="item-head">
        <h3><RichText segs={item.title} /></h3>
        <SaveToggle saved={saved} onToggle={onToggleSave} />
      </div>
      {/* Under the title, so a failed archive can never read as the previous item's error. */}
      {done && <DoneState control={done} />}
      <p><RichText segs={item.summary} /></p>
      {hasDetail && (
        <details>
          <summary>Podrobnosti</summary>
          <p><RichText segs={item.detail} /></p>
        </details>
      )}
      <ExplainSection item={item} editionId={editionId} onResearch={research?.onOpen} />
      <div className="row">
        <SourceChips sources={item.sources} onSource={onSource} />
        {item.no !== undefined && <ItemNo no={item.no} />}
        <LinksRow links={item.links} sources={item.sources} />
        {research && <ResearchButton status={research.status} onOpen={research.onOpen} />}
        {done && <DoneButton control={done} />}
        {feedback && (
          <div className="fb" role="group" aria-label="Zpětná vazba k položce">
            {ITEM_FEEDBACK.map((f) => (
              <button key={f.type} type="button" className={feedback.given.has(`${f.type}:${item.id}`) ? 'on' : undefined}
                aria-pressed={feedback.given.has(`${f.type}:${item.id}`)} onClick={() => feedback.onItemFeedback(item, f.type)}>
                {f.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </article>
    </LinkScopeContext.Provider>
  );
}

/** "Zjisti víc" (V0.2): starts a research only when the item has none; otherwise opens it. Shows a running research
 * even while its panel is closed. */
export function ResearchButton({ status, onOpen }: { status: ResearchStatus | null; onOpen(): void }) {
  const running = status === 'queued' || status === 'running';
  const label = status === null ? 'Zjisti víc' : running ? 'Rešerše běží…' : status === 'ok' ? 'Rešerše' : 'Rešerše nedokončena';
  return (
    <button type="button" className={status === null ? 'research-btn' : `research-btn has ${status}`} data-research={status ?? 'none'}
      title={status === null
        ? 'Hned spustí rešerši z veřejných zdrojů (počítá se do denního rozpočtu rešerší) a uloží položku na později, aby výsledek zůstal dostupný'
        : 'Otevřít rešerši'}
      onClick={onOpen}>
      {running && <span className="spin" aria-hidden="true" />}{label}
    </button>
  );
}

/** Bookmark toggle "Uloženo na později": no dialog unless the item has a research; the pressed state is the source of
 * truth for assistive tech. */
export function SaveToggle({ saved, onToggle }: { saved: boolean; onToggle(): void }) {
  return (
    <button type="button" className={saved ? 'save-toggle on' : 'save-toggle'} aria-label="Uložit na později" aria-pressed={saved}
      title={saved ? 'Uloženo na později – kliknutím odeberete' : 'Uložit na později'}
      onClick={(e) => { e.preventDefault(); onToggle(); }}>
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
        <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z" fill={saved ? 'currentColor' : 'none'} stroke="currentColor"
          strokeWidth="1.8" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

export function SourceChips({ sources, onSource }: { sources: ViewSource[]; onSource(ref: string): void }) {
  if (sources.length === 0) return null;
  return (
    <span>
      Zdroje:{' '}
      {sources.map((s, i) => (
        <span key={s.ref}>
          {i > 0 && ' '}
          <button type="button" className="chip" title={`${s.from} · ${s.subject}`} aria-label={`${s.ref} – ${s.subject} (${s.from})`}
            onClick={() => onSource(s.ref)}>{s.ref}</button>
        </span>
      ))}
    </span>
  );
}

/** Persistent item identifier "Položka #123" (schema v5): quiet text in the footer, a click copies it. */
export function ItemNo({ no }: { no: number }) {
  const label = `Položka #${no}`;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const h = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(h);
  }, [copied]);
  const copy = () => {
    void navigator.clipboard?.writeText(label).then(() => setCopied(true), () => setCopied(false));
  };
  return (
    <button type="button" className="item-no" aria-label={`${label} – zkopírovat`} title="Zkopírovat identifikátor položky" onClick={copy}>
      {copied ? 'Zkopírováno' : label}
    </button>
  );
}

// Item links chosen by the editor. Each says which message it comes from (tooltip; visibly when the item has several
// source messages).
function LinksRow({ links, sources }: { links: ViewItem['links']; sources: ViewSource[] }) {
  if (links.length === 0) return null;
  const many = new Set(sources.map((s) => s.n)).size > 1;
  return <>{links.map((l, i) => {
    const src = l.n === undefined ? undefined : sources.find((s) => s.n === l.n);
    const ref = /^\[(URL[1-9][0-9]*)\]$/.exec(l.ref)?.[1];
    return (
      <span key={`${l.ref}-${i}`} className="item-link" title={src ? `Odkaz ze zprávy #${src.n}: ${src.from} · ${src.subject}` : undefined}>
        <SafeLink href={l.href} label={l.label} resolve={l.resolve} refKey={ref} />
        {many && src && <span className="link-src"> (#{src.n})</span>}
      </span>
    );
  })}</>;
}
