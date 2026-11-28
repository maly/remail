import type { Db, EditionView, ViewItem } from '../types.ts';
import type { ReadableArtifacts } from './publish.ts';
import { readBuildView } from './queries.ts';
import { getBuild } from './freeze.ts';

// Persistent item numbers ("Položka #123", schema v5). One global sequence (item_numbers.no, AUTOINCREMENT = never
// reused), assigned in the publication transaction in the order the edition shows its items. view.json stays immutable
// (hashes, replay): the number is attached when an edition or a saved item is read.

// Item ids of a view in display order (sections as the view lists them, items in section order).
export const viewItemIds = (view: EditionView): string[] => view.sections.flatMap((s) => s.items.map((it) => it.id));

// Inside the publication transaction (publishTx) or the start-up backfill.
export function assignItemNumbers(db: Db, buildId: number, itemIds: string[]): number {
  let n = 0;
  for (const itemId of itemIds) {
    n += db.run('INSERT INTO item_numbers (build_id, item_id) VALUES (?, ?) ON CONFLICT (build_id, item_id) DO NOTHING',
      buildId, itemId).changes;
  }
  return n;
}

// Editions published before schema v5 (or whose numbering is missing): numbered in build order, one transaction per
// edition. Returns how many items got a number. Idempotent.
export function numberPublishedItems(db: Db, artifacts: ReadableArtifacts): number {
  const ids = db.all<{ id: number }>(
    `SELECT b.id FROM builds b WHERE b.status = 'published' AND b.view_sha256 IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM item_numbers i WHERE i.build_id = b.id) ORDER BY b.id`).map((r) => r.id);
  let total = 0;
  for (const id of ids) {
    const view = readBuildView(artifacts, getBuild(db, id)!);
    total += db.tx(() => assignItemNumbers(db, id, viewItemIds(view)));
  }
  return total;
}

function numbersOf(db: Db, buildId: number): Map<string, number> {
  return new Map(db.all<{ item_id: string; no: number }>('SELECT item_id, no FROM item_numbers WHERE build_id = ?', buildId)
    .map((r) => [r.item_id, r.no]));
}

const numbered = (item: ViewItem, no: number | undefined): ViewItem => (no === undefined ? item : { ...item, no });

export function withItemNumbers(db: Db, view: EditionView): EditionView {
  const nos = numbersOf(db, view.buildId);
  return { ...view, sections: view.sections.map((s) => ({ ...s, items: s.items.map((it) => numbered(it, nos.get(it.id))) })) };
}

export function withItemNumber(db: Db, buildId: number, item: ViewItem): ViewItem {
  const r = db.get<{ no: number }>('SELECT no FROM item_numbers WHERE build_id = ? AND item_id = ?', buildId, item.id);
  return numbered(item, r?.no);
}
