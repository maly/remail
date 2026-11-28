import { EngineError } from '../errors.ts';
import type { Clock, Db, FeedbackInput, FeedbackService, FeedbackType } from '../types.ts';
import { parseSourceRef } from './assemble.ts';
import { getBuild } from './freeze.ts';
import type { EngineQueries } from './queries.ts';

// User feedback (spec §8): four types, optional comment, bound to the edition, the source (missing) or the item
// (other types) and to the exact versions of the editor input, output, configuration and view (hashes from builds).
// Nothing is changed automatically; feedback is diagnostic input for manual work on the prompt and profile.

export const FEEDBACK_TYPES: ReadonlySet<FeedbackType> = new Set(['missing', 'underrated', 'overrated', 'factual_error']);
export const COMMENT_MAX = 4000;

const bad = (m: string) => new EngineError('bad_request', m);

export function createFeedbackService(o: { db: Db; clock: Clock; queries: Pick<EngineQueries, 'view' | 'manifest'> }): FeedbackService {
  const { db, clock } = o;

  return {
    add(i: FeedbackInput) {
      if (!i || typeof i !== 'object') throw bad('invalid feedback');
      if (!Number.isInteger(i.editionId)) throw bad('invalid editionId');
      if (!FEEDBACK_TYPES.has(i.type)) throw bad('invalid feedback type');
      if (i.comment !== undefined && i.comment !== null && typeof i.comment !== 'string') throw bad('invalid comment');
      const comment = typeof i.comment === 'string' && i.comment.trim() ? i.comment.trim() : null;
      if (comment && comment.length > COMMENT_MAX) throw bad('comment too long');
      if (i.itemId !== undefined && i.itemId !== null && typeof i.itemId !== 'string') throw bad('invalid itemId');
      if (i.sourceRef !== undefined && i.sourceRef !== null && typeof i.sourceRef !== 'string') throw bad('invalid sourceRef');
      const itemId = i.itemId || null;
      const sourceRef = i.sourceRef || null;

      // The edition must be visible (published, not expired); throws not_found / expired otherwise.
      let view, manifest;
      try {
        view = o.queries.view(i.editionId);
        manifest = o.queries.manifest(i.editionId);
      } catch (e) {
        if (e instanceof EngineError && (e.code === 'not_found' || e.code === 'expired')) throw bad(`edition ${e.code}`);
        throw e;
      }
      const sourceExists = (ref: string) => {
        const p = parseSourceRef(ref);
        const r = p ? manifest.refs.find((x) => x.n === p.n) : undefined;
        return !!p && !!r && (p.k === null || (!!r.snippets && p.k <= r.snippets.length));
      };
      if (i.type === 'missing') {
        if (itemId) throw bad('missing feedback binds to a source, not to an item');
        if (!sourceRef || !sourceExists(sourceRef)) throw bad('missing feedback needs a source of the edition');
      } else {
        const item = itemId ? view.sections.flatMap((s) => s.items).find((it) => it.id === itemId) : undefined;
        if (!item) throw bad('feedback needs an item of the edition');
        if (sourceRef && !item.sources.some((s) => s.ref === sourceRef)) throw bad('sourceRef is not a source of the item');
      }
      const b = getBuild(db, i.editionId)!;
      const id = db.run(
        `INSERT INTO feedback (build_id, type, item_id, source_ref, comment, config_sha256, input_sha256, output_sha256, view_sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        b.id, i.type, i.type === 'missing' ? null : itemId, sourceRef, comment,
        b.config_sha256!, b.input_sha256!, b.output_sha256!, b.view_sha256!, clock.now(),
      ).lastInsertRowid;
      return { id };
    },

    list(editionId: number): FeedbackInput[] {
      return db.all<{ type: FeedbackType; item_id: string | null; source_ref: string | null; comment: string | null }>(
        'SELECT type, item_id, source_ref, comment FROM feedback WHERE build_id = ? ORDER BY id', editionId,
      ).map((r) => ({
        editionId, type: r.type,
        ...(r.item_id !== null ? { itemId: r.item_id } : {}),
        ...(r.source_ref !== null ? { sourceRef: r.source_ref } : {}),
        ...(r.comment !== null ? { comment: r.comment } : {}),
      }));
    },
  };
}
