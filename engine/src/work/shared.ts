import type { ContentStatus, Db, RawMessage } from '../types.ts';

// Queries shared by the workers. Message text is read from SQLite only to build masked model inputs.

export interface MessageRow {
  seq: number; account: string; gmail_id: string; internal_date: number; content_status: ContentStatus;
  from_hdr: string | null; subject: string; body: string | null; text_extraction_version: number | null;
}

export const MESSAGE_COLUMNS = `m.seq, m.account, m.gmail_id, m.internal_date, c.status AS content_status, c.from_hdr,
  c.subject, c.body, c.text_extraction_version`;

export function toRaw(r: MessageRow): RawMessage {
  return {
    seq: r.seq, account: r.account, gmailId: r.gmail_id, internalDate: r.internal_date, contentStatus: r.content_status,
    from: r.from_hdr ?? '', subject: r.subject, body: r.body ?? '', textExtractionVersion: r.text_extraction_version ?? 1,
  };
}

export function bootstrapResolved(db: Db): boolean {
  return db.get<{ status: string }>('SELECT status FROM bootstrap WHERE id = 1')?.status === 'resolved';
}
