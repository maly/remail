import { techError } from '../../../src/util.js';
import { EngineError } from '../errors.ts';
import { isGmailError } from '../gmail/port.ts';
import type {
  Clock, Db, DoneArchive, DoneRestore, DoneService, DoneSourceDto, DoneStateDto, DoneStatus, EditionView, EventBus, GmailInboxPort,
  GmailPort,
} from '../types.ts';
import { ITEM_ID } from './saved.ts';

// V0.2 "Vyřízeno" (zadání .devdoc/ReMail_V0.2_Vyrizeno_zadani.md): the reader marks an editorial item as handled and its
// source messages leave the Gmail Inbox. The only Gmail mutations of the engine (INBOX off / back on) happen here, and
// only on an explicit request of the reader (API); no model, agent, worker or scheduler holds the inbox port.
//
// The state belongs to the item (build_id, item_id) and lives in done_ops / done_op_messages, never in the edition's
// artifacts. It changes nothing else: messages, delta membership, saved items, research, explanations and feedback stay.
//
// Restoring is exact: INBOX goes back only where this operation removed it (had_inbox = 1 when checked), and not while
// another handled item still covers the same message – that item then takes the restore over (its row becomes
// 'removed'), so the last undo of a shared message brings it back and no undo moves a message the reader archived
// themselves into the Inbox.
//
// Every operation runs alone (one queue): two items sharing a message never race on its INBOX label.

const ARCHIVED = new Set<DoneArchive>(['removed', 'already', 'gone']);
const COVERING = ['done', 'partial', 'archiving'];       // statuses of operations that still want their messages archived

interface OpRow { id: number; build_id: number; item_id: string; status: DoneStatus; created_at: number; updated_at: number }
interface MsgRow { op_id: number; ref: string; account: string; gmail_id: string; had_inbox: number | null; archive: DoneArchive;
  restore: DoneRestore | null; error_code: DoneSourceDto['errorCode']; error: string | null }

export interface DoneDeps {
  db: Db;
  clock: Clock;
  events: Pick<EventBus, 'emit'>;
  gmail: Pick<GmailPort, 'getMetadata'>;                  // reads: is the message still in the Inbox?
  inbox: GmailInboxPort;                                   // the two mutations
  queries: { view(id: number): EditionView };              // a new mark needs a visible edition (404 / 410)
}

export function createDoneService(d: DoneDeps): DoneService & { recover(): number } {
  const { db, clock } = d;
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  function checkId(editionId: number, itemId: string): void {
    if (!Number.isInteger(editionId) || editionId <= 0 || typeof itemId !== 'string' || !ITEM_ID.test(itemId)) {
      throw new EngineError('not_found', 'item not found');
    }
  }

  const activeOp = (editionId: number, itemId: string) => db.get<OpRow>(
    "SELECT * FROM done_ops WHERE build_id = ? AND item_id = ? AND status <> 'undone'", editionId, itemId);
  const rows = (opId: number) => db.all<MsgRow>('SELECT * FROM done_op_messages WHERE op_id = ? ORDER BY rowid', opId);
  const setStatus = (opId: number, status: DoneStatus) =>
    db.run('UPDATE done_ops SET status = ?, updated_at = ? WHERE id = ?', status, clock.now(), opId);

  function updateRow(r: MsgRow, set: Partial<Pick<MsgRow, 'had_inbox' | 'archive' | 'restore' | 'error_code' | 'error'>>): void {
    const next = { ...r, ...set };
    db.run(`UPDATE done_op_messages SET had_inbox = ?, archive = ?, restore = ?, error_code = ?, error = ?, updated_at = ?
      WHERE op_id = ? AND account = ? AND gmail_id = ?`,
    next.had_inbox, next.archive, next.restore, next.error_code, next.error, clock.now(), r.op_id, r.account, r.gmail_id);
    Object.assign(r, set);
  }

  function dto(op: OpRow): DoneStateDto {
    const o = db.get<OpRow>('SELECT * FROM done_ops WHERE id = ?', op.id)!;
    return {
      editionId: o.build_id, itemId: o.item_id, status: o.status, createdAt: o.created_at, updatedAt: o.updated_at,
      sources: rows(o.id).map((r) => ({ ref: r.ref, account: r.account, gmailId: r.gmail_id, archive: r.archive, restore: r.restore,
        error: r.error, errorCode: r.error_code })),
    };
  }

  // Only technical facts (HTTP status, Gmail reason) – never message text.
  function failure(e: unknown): Pick<MsgRow, 'error_code' | 'error'> {
    const code = isGmailError(e, 'insufficient_scope') ? 'insufficient_scope' : isGmailError(e, 'invalid_grant') ? 'invalid_grant' : 'gmail_error';
    return { error_code: code, error: techError(e).slice(0, 200) };
  }

  async function archiveOne(r: MsgRow): Promise<void> {
    // A read-only grant fails before any request: nothing reaches Gmail.
    if (!d.inbox.writable(r.account)) {
      updateRow(r, { archive: 'failed', error_code: 'insufficient_scope', error: 'gmail.modify not granted' });
      return;
    }
    try {
      const meta = await d.gmail.getMetadata(r.account, r.gmail_id);
      if (meta === null) {
        updateRow(r, { archive: 'gone', error_code: null, error: null });
        return;
      }
      if (!(meta.labelIds ?? []).includes('INBOX')) {
        // Not in the Inbox: either archived before (already), or by this very operation in an interrupted attempt.
        updateRow(r, { archive: r.had_inbox === 1 ? 'removed' : 'already', error_code: null, error: null });
        return;
      }
      updateRow(r, { had_inbox: 1 });                      // persisted before the request: a crash after it still restores
      await d.inbox.archive(r.account, r.gmail_id);
      updateRow(r, { archive: 'removed', error_code: null, error: null });
    } catch (e) {
      if (isGmailError(e, 'not_found')) updateRow(r, { archive: 'gone', error_code: null, error: null });
      else updateRow(r, { archive: 'failed', ...failure(e) });
    }
  }

  // Another operation that still wants this message archived and actually holds it out of the Inbox.
  const coveringRow = (r: MsgRow) => db.get<MsgRow>(
    `SELECT m.* FROM done_op_messages m JOIN done_ops o ON o.id = m.op_id
      WHERE m.account = ? AND m.gmail_id = ? AND m.op_id <> ? AND m.archive IN ('removed','already')
        AND o.status IN (${COVERING.map(() => '?').join(',')}) ORDER BY o.id LIMIT 1`,
    r.account, r.gmail_id, r.op_id, ...COVERING);

  async function restoreOne(r: MsgRow): Promise<void> {
    // Candidates: INBOX was taken away by this operation (or the request may have reached Gmail before a failure).
    const candidate = r.archive === 'removed' || ((r.archive === 'failed' || r.archive === 'pending') && r.had_inbox === 1);
    if (!candidate) {
      updateRow(r, { restore: 'not_needed', error_code: null, error: null });
      return;
    }
    const other = coveringRow(r);
    if (other) {
      db.tx(() => {
        updateRow(r, { restore: 'kept', error_code: null, error: null });
        if (other.archive === 'already') updateRow(other, { archive: 'removed', had_inbox: 1 });   // takes the restore over
      });
      return;
    }
    try {
      await d.inbox.unarchive(r.account, r.gmail_id);
      updateRow(r, { restore: 'restored', error_code: null, error: null });
    } catch (e) {
      if (isGmailError(e, 'not_found')) updateRow(r, { restore: 'not_needed', error_code: null, error: null });
      else updateRow(r, { restore: 'failed', ...failure(e) });
    }
  }

  const emit = (op: OpRow, status: DoneStatus) =>
    d.events.emit({ type: 'done_changed', data: { editionId: op.build_id, itemId: op.item_id, status } });

  function start(editionId: number, itemId: string): OpRow {
    const view = d.queries.view(editionId);
    const item = view.sections.flatMap((s) => s.items).find((it) => it.id === itemId);
    if (!item) throw new EngineError('not_found', 'item not found');
    const now = clock.now();
    return db.tx(() => {
      const id = db.run("INSERT INTO done_ops (build_id, item_id, status, created_at, updated_at) VALUES (?, ?, 'archiving', ?, ?)",
        editionId, itemId, now, now).lastInsertRowid;
      // Every distinct source message, across all accounts (one row even when the item cites it twice).
      for (const s of item.sources) {
        db.run(`INSERT INTO done_op_messages (op_id, ref, account, gmail_id, archive, updated_at) VALUES (?, ?, ?, ?, 'pending', ?)
          ON CONFLICT (op_id, account, gmail_id) DO NOTHING`, id, s.ref, s.account, s.gmailId, now);
      }
      return db.get<OpRow>('SELECT * FROM done_ops WHERE id = ?', id)!;
    });
  }

  return {
    list(editionId) {
      return db.all<OpRow>("SELECT * FROM done_ops WHERE build_id = ? AND status <> 'undone' ORDER BY id", editionId).map(dto);
    },

    async mark(editionId, itemId) {
      checkId(editionId, itemId);
      return exclusive(async () => {
        let op = activeOp(editionId, itemId);
        if (op?.status === 'done') return dto(op);
        if (!op) {
          op = start(editionId, itemId);
        } else {
          // Finishing a partial operation, or re-marking one whose undo did not finish: only what is not archived now.
          db.tx(() => {
            for (const r of rows(op!.id)) {
              if (r.restore === 'restored' || r.restore === 'kept') {
                updateRow(r, { archive: 'pending', had_inbox: null, restore: null, error_code: null, error: null });
              } else if (r.restore !== null) {
                updateRow(r, { restore: null, error_code: null, error: null });
              }
              if (r.archive === 'failed') updateRow(r, { archive: 'pending', error_code: null, error: null });
            }
            setStatus(op!.id, 'archiving');
          });
        }
        emit(op, 'archiving');
        for (const r of rows(op.id)) if (r.archive === 'pending') await archiveOne(r);
        const status: DoneStatus = rows(op.id).every((r) => ARCHIVED.has(r.archive)) ? 'done' : 'partial';
        setStatus(op.id, status);
        emit(op, status);
        return dto(op);
      });
    },

    async undo(editionId, itemId) {
      checkId(editionId, itemId);
      return exclusive(async () => {
        const op = activeOp(editionId, itemId);
        if (!op) {
          const last = db.get<OpRow>('SELECT * FROM done_ops WHERE build_id = ? AND item_id = ? ORDER BY id DESC LIMIT 1', editionId, itemId);
          if (!last) throw new EngineError('not_found', 'item is not handled');
          return dto(last);
        }
        setStatus(op.id, 'restoring');
        emit(op, 'restoring');
        for (const r of rows(op.id)) if (r.restore === null || r.restore === 'failed') await restoreOne(r);
        const status: DoneStatus = rows(op.id).some((r) => r.restore === 'failed') ? 'undo_partial' : 'undone';
        setStatus(op.id, status);
        emit(op, status);
        return dto(op);
      });
    },

    // After a crash: a pass that did not finish is shown as what it is (partial / undo_partial); nothing is retried
    // without the reader. A message whose request may have reached Gmail keeps had_inbox = 1 and is handled exactly.
    recover() {
      return db.tx(() => {
        let n = 0;
        for (const op of db.all<OpRow>("SELECT * FROM done_ops WHERE status IN ('archiving','restoring')")) {
          n++;
          if (op.status === 'archiving') {
            for (const r of rows(op.id)) {
              if (r.archive === 'pending') updateRow(r, { archive: 'failed', error_code: 'interrupted', error: 'interrupted' });
            }
            setStatus(op.id, rows(op.id).every((r) => ARCHIVED.has(r.archive)) ? 'done' : 'partial');
          } else {
            for (const r of rows(op.id)) {
              if (r.restore === null) updateRow(r, { restore: 'failed', error_code: 'interrupted', error: 'interrupted' });
            }
            setStatus(op.id, 'undo_partial');
          }
        }
        return n;
      });
    },
  };
}
