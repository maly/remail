import type { ResearchStatus, SavedItemDto } from '../../../src/types.ts';
import { formatDateTime } from '@/lib/format';
import { Item, savedKey } from './Edition';

/** "Uloženo na později": one list, newest save first (server order), rendered with the same editorial component as the edition,
 * plus the original edition's date. Independent of the selected edition and of whether any edition is visible. */
export function SavedList({ items, error, onSource, onToggleSave, isSaved, research, onResearch }: {
  items: SavedItemDto[] | null; error: string | null;
  onSource(s: SavedItemDto, ref: string): void; onToggleSave(s: SavedItemDto): void; isSaved(s: SavedItemDto): boolean;
  research: ReadonlyMap<string, ResearchStatus>; onResearch(s: SavedItemDto): void;
}) {
  if (error && !items) return <p className="warn-text" role="alert">Kolekci se nepodařilo načíst: {error}</p>;
  if (!items) return <p className="meta"><span className="spin" />Načítám…</p>;
  if (items.length === 0) return <div className="empty-state" data-testid="saved-empty"><p>Zatím tu nemáte žádné uložené položky.</p></div>;
  return (
    <section className="sec" aria-label="Uloženo na později" data-testid="saved-list">
      {items.map((s) => (
        <Item key={`${s.editionId}/${s.itemId}`} item={s.item} editionId={s.editionId} saved={isSaved(s)} onToggleSave={() => onToggleSave(s)}
          onSource={(ref) => onSource(s, ref)}
          research={{ status: research.get(savedKey(s.editionId, s.itemId)) ?? null, onOpen: () => onResearch(s) }}
          eyebrow={<div className="eyebrow">Z vydání {formatDateTime(s.edition.publishedAt)} · {s.edition.label}{s.edition.trigger === 'adhoc' ? ' · na vyžádání' : ''}</div>} />
      ))}
    </section>
  );
}
