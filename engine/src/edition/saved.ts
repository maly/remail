import { EngineError } from '../errors.ts';
import type { Clock, Db, EventBus, SavedItemDto, SavedService, SourceDetailDto, ViewItem } from '../types.ts';
import { getBuild, labelOf, type BuildRow } from './freeze.ts';
import type { ReadableArtifacts } from './publish.ts';
import { readBuildView, sourceDetail } from './queries.ts';
import { withItemNumber } from './items.ts';

// "Uloženo na později" (formerly "K návratu"): the reader's passive collection of editorial items. Identity (editionId = build id, itemId = view item
// id). The row stores only the identity, the save time and the view hash; title, summary, detail, sources and links are
// always read from the edition's immutable, sha256-verified artifacts, so nothing is re-edited or copied (no further copy
// of authentication secrets either: prepared texts are already masked and redacted).
// Saved items have no expiry and stay readable after the edition expired, but only the saved item and its own sources:
// the rest of an expired edition stays closed. Saving needs a visible edition (the reader saves what they read).
// Saving/removing never touches messages, the delta, builds, feedback, the profile, nor calls a model.

export const ITEM_ID = /^(stalo_se|potrebuje|zajimave|dalsi)\.(0|[1-9][0-9]{0,3})$/;

interface SavedRow { id: number; build_id: number; item_id: string; view_sha256: string; saved_at: number }

export interface SavedDeps {
  db: Db;
  clock: Clock;
  artifacts: ReadableArtifacts;
  events: Pick<EventBus, 'emit'>;
  queries: { view(id: number): unknown };    // visibility check on save (not_found / expired)
}

export function createSavedService(d: SavedDeps): SavedService {
  const { db, clock, artifacts } = d;

  function checkId(editionId: number, itemId: string): void {
    if (!Number.isInteger(editionId) || editionId <= 0 || typeof itemId !== 'string' || !ITEM_ID.test(itemId)) {
      throw new EngineError('not_found', 'item not found');
    }
  }

  function publishedBuild(id: number): BuildRow {
    const b = getBuild(db, id);
    if (!b || b.status !== 'published' || b.published_at === null || !b.view_sha256 || !b.input_sha256) {
      throw new EngineError('not_found', 'edition not found');
    }
    return b;
  }

  const findItem = (b: BuildRow, viewSha: string, itemId: string): ViewItem | undefined =>
    readBuildView(artifacts, { ...b, view_sha256: viewSha }).sections.flatMap((s) => s.items).find((it) => it.id === itemId);

  function dto(r: SavedRow, b: BuildRow, item: ViewItem): SavedItemDto {
    return { editionId: r.build_id, itemId: r.item_id, savedAt: r.saved_at,
      edition: { publishedAt: b.published_at!, label: labelOf(b.trigger, b.slot_utc), trigger: b.trigger },
      item: withItemNumber(db, r.build_id, item) };
  }

  function savedRow(editionId: number, itemId: string): SavedRow | undefined {
    return db.get<SavedRow>('SELECT id, build_id, item_id, view_sha256, saved_at FROM saved_items WHERE build_id = ? AND item_id = ?',
      editionId, itemId);
  }

  return {
    list() {
      const rows = db.all<SavedRow>('SELECT id, build_id, item_id, view_sha256, saved_at FROM saved_items ORDER BY saved_at DESC, id DESC');
      const builds = new Map<number, BuildRow>();
      return rows.flatMap((r) => {
        let b = builds.get(r.build_id);
        if (!b) {
          b = publishedBuild(r.build_id);
          builds.set(r.build_id, b);
        }
        const item = findItem(b, r.view_sha256, r.item_id);
        return item ? [dto(r, b, item)] : [];
      });
    },

    save(editionId, itemId) {
      checkId(editionId, itemId);
      const existing = savedRow(editionId, itemId);
      if (!existing) d.queries.view(editionId);          // a new save needs a visible edition (404 / 410 otherwise)
      const b = publishedBuild(editionId);
      const item = findItem(b, b.view_sha256!, itemId);
      if (!item) throw new EngineError('not_found', 'item not found');
      // Idempotent: a repeated save keeps the original row and its position in the collection.
      const inserted = db.run(
        'INSERT INTO saved_items (build_id, item_id, view_sha256, saved_at) VALUES (?, ?, ?, ?) ON CONFLICT (build_id, item_id) DO NOTHING',
        editionId, itemId, b.view_sha256!, clock.now(),
      ).changes === 1;
      const row = savedRow(editionId, itemId)!;
      if (inserted) d.events.emit({ type: 'saved_changed', data: { editionId, itemId, saved: true } });
      return dto(row, b, item);
    },

    remove(editionId, itemId) {
      checkId(editionId, itemId);
      const removed = db.run('DELETE FROM saved_items WHERE build_id = ? AND item_id = ?', editionId, itemId).changes === 1;
      if (removed) d.events.emit({ type: 'saved_changed', data: { editionId, itemId, saved: false } });
      return { removed };
    },

    source(editionId, itemId, ref): SourceDetailDto {
      checkId(editionId, itemId);
      const r = savedRow(editionId, itemId);
      if (!r) throw new EngineError('not_found', 'item not saved');
      const b = publishedBuild(editionId);
      const item = findItem(b, r.view_sha256, itemId);
      // Only the sources the saved item itself cites, never other messages of the (possibly expired) edition.
      if (!item || !item.sources.some((s) => s.ref === ref)) throw new EngineError('not_found', 'source not found');
      return sourceDetail(artifacts, b, ref);
    },
  };
}
