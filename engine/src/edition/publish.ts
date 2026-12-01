import { statSync } from 'node:fs';
import { EngineError } from '../errors.ts';
import type { ArtifactStore, Db, Ms } from '../types.ts';
import { ownsDb } from '../instance.ts';
import { IntegrityError } from './freeze.ts';
import { HANDLED_MESSAGE_SQL } from './done.ts';
import { assignItemNumbers } from './items.ts';

// Publication transaction (architecture §8.4): consumption of the WHOLE snapshot and 'published' are one SQLite
// transaction (WAL, synchronous=FULL). Every artifact needed to display and reproduce the edition is written and
// re-verified before BEGIN. A build that is no longer 'building', belongs to another boot, whose process no longer
// owns the database (meta.instance) or that missed its deadline does not pass the first step.

export interface ReadableArtifacts extends ArtifactStore { absPath(rel: string): string }

// Reads an artifact by path and expected sha256 (size from the file system); EngineError conflict on mismatch,
// not_found when missing.
export function readVerified(store: ReadableArtifacts, path: string, sha256: string): string {
  let bytes: number;
  try {
    bytes = statSync(store.absPath(path)).size;
  } catch {
    throw new EngineError('not_found', `artifact missing: ${path}`);
  }
  return store.read({ path, sha256, bytes });
}

// Test hooks (crash/restart simulation). Production passes none.
export interface PublishHooks {
  beforeTx?(buildId: number): void;
  inTx?(buildId: number): void;         // after UPDATE messages, before UPDATE builds and COMMIT
  afterCommit?(buildId: number): void;
}

export type PublishOutcome =
  | { ok: true }
  | { ok: false; why: 'not_building' | 'other_boot' | 'deadline' }
  | { ok: false; why: 'integrity'; detail: string };

export interface PublishArgs {
  buildId: number;
  bootId: string;
  now: () => Ms;
  publishedAt: Ms;
  outputSha256: string;
  viewSha256: string;
  assemblerVersion: number;
  itemIds: string[];                    // view items in display order → persistent item numbers (schema v5)
  timingsJson: () => string;
  hooks?: PublishHooks;
}

export function publishTx(db: Db, a: PublishArgs): PublishOutcome {
  a.hooks?.beforeTx?.(a.buildId);
  try {
    return db.tx(() => {
      const b = db.get<{ status: string; boot_id: string; deadline_at: number; snapshot_count: number | null }>(
        'SELECT status, boot_id, deadline_at, snapshot_count FROM builds WHERE id = ?', a.buildId);
      if (!b || b.status !== 'building') return { ok: false as const, why: 'not_building' as const };
      // The row must be ours AND this process must still own the database (a takeover may not have been noticed yet).
      if (b.boot_id !== a.bootId || !ownsDb(db, a.bootId)) return { ok: false as const, why: 'other_boot' as const };
      const now = a.now();
      if (now >= b.deadline_at) return { ok: false as const, why: 'deadline' as const };
      const consumed = db.run(
        `UPDATE messages SET state = 'processed', processed_build = ?1, state_at = ?2
          WHERE seq IN (SELECT message_seq FROM build_messages WHERE build_id = ?1) AND state = 'pending'`,
        a.buildId, now,
      ).changes;
      if (consumed !== b.snapshot_count) {
        throw new IntegrityError(`consumed ${consumed} of ${b.snapshot_count ?? 0} snapshot messages`);
      }
      // V0.2 "Příchozí pošta": handled messages the snapshot skipped leave the queue with this edition – only those
      // still handled now (an undo between the snapshot and the publication puts the message into the next build).
      db.run(
        `UPDATE messages SET state = 'processed', processed_build = ?1, state_at = ?2
          WHERE seq IN (SELECT message_seq FROM build_skipped WHERE build_id = ?1) AND state = 'pending'
            AND seq IN (SELECT m.seq FROM messages m WHERE ${HANDLED_MESSAGE_SQL})`,
        a.buildId, now,
      );
      assignItemNumbers(db, a.buildId, a.itemIds);
      a.hooks?.inTx?.(a.buildId);
      const r = db.run(
        `UPDATE builds SET status = 'published', phase = 'done', published_at = ?, finished_at = ?, output_sha256 = ?,
           view_sha256 = ?, assembler_version = ?, timings_json = ? WHERE id = ? AND status = 'building'`,
        a.publishedAt, now, a.outputSha256, a.viewSha256, a.assemblerVersion, a.timingsJson(), a.buildId,
      );
      if (r.changes !== 1) throw new IntegrityError('build row changed during publication');
      return { ok: true as const };
    });
  } catch (e) {
    if (e instanceof IntegrityError) return { ok: false, why: 'integrity', detail: e.message };
    throw e;
  }
}
