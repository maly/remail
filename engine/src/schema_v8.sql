-- Schema version 8 (27. 11. 2026): ReMail V0.2 "Vyřízeno" – the reader marks an editorial item as handled and its source
-- messages leave the Gmail Inbox (INBOX label removed). Zadání .devdoc/ReMail_V0.2_Vyrizeno_zadani.md.
--
-- done_ops: one operation per item identity (build_id, item_id), outside the edition's immutable artifacts. At most one
--   active operation per item (status <> 'undone'); an undone operation stays as history and a new mark starts a new one.
--   archiving / restoring = a Gmail pass is running (after a crash: partial / undo_partial, see done.ts recover()).
-- done_op_messages: every distinct source message of the item (account, gmail_id) with its own state.
--   had_inbox = 1: INBOX was present when this operation checked the message, i.e. the operation is the one that removes
--   it (even if the request was interrupted after reaching Gmail); NULL = not checked yet.
--   archive: pending | removed (this operation took INBOX away) | already (not in the Inbox) | gone (message no longer
--   exists) | failed. restore (on undo): restored | kept (another handled item still covers the message and takes over
--   the restore) | not_needed | failed.
--   error = technical reason only (techError, HTTP status, Gmail reason); never message text.
-- Nothing here touches messages, build_messages, saved_items, research, explanations or feedback.

CREATE TABLE done_ops (
  id INTEGER PRIMARY KEY,
  build_id INTEGER NOT NULL REFERENCES builds(id),
  item_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('archiving','done','partial','restoring','undo_partial','undone')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL) STRICT;
CREATE UNIQUE INDEX done_ops_active ON done_ops(build_id, item_id) WHERE status <> 'undone';

CREATE TABLE done_op_messages (
  op_id INTEGER NOT NULL REFERENCES done_ops(id),
  ref TEXT NOT NULL,
  account TEXT NOT NULL,
  gmail_id TEXT NOT NULL,
  had_inbox INTEGER CHECK (had_inbox IN (0, 1)),
  archive TEXT NOT NULL CHECK (archive IN ('pending','removed','already','gone','failed')),
  restore TEXT CHECK (restore IN ('restored','kept','not_needed','failed')),
  error_code TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (op_id, account, gmail_id)) STRICT;
CREATE INDEX done_op_messages_msg ON done_op_messages(account, gmail_id);
