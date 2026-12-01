-- Schema version 11 (1. 12. 2026): ReMail V0.2 "Příchozí pošta" – the reader marks a single message handled (the login
-- panel, the incoming list) and builds skip handled messages. Zadání .devdoc/ReMail_V0.2_Prichozi_posta_zadani.md.
--
-- 1. done_ops gains the kind of operation: 'item' (an editorial item, build_id + item_id, as in v8) or 'message' (one
--    message, account + gmail_id). Rebuilt (new table, copy with kind = 'item', drop, rename) with foreign keys off;
--    db.ts checks PRAGMA foreign_key_check before committing. Ids are kept, done_op_messages keeps referencing them.
--    One active operation per item and per message (partial unique indexes).
-- 2. build_skipped: messages a build left out of its snapshot because they were handled; the publication marks them
--    processed by that build if they are still handled then.
-- No mail text here.

CREATE TABLE done_ops_v11 (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'item' CHECK (kind IN ('item','message')),
  build_id INTEGER REFERENCES builds(id),
  item_id TEXT,
  account TEXT,
  gmail_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('archiving','done','partial','restoring','undo_partial','undone')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((kind = 'item' AND build_id IS NOT NULL AND item_id IS NOT NULL AND account IS NULL AND gmail_id IS NULL)
      OR (kind = 'message' AND build_id IS NULL AND item_id IS NULL AND account IS NOT NULL AND gmail_id IS NOT NULL))) STRICT;
INSERT INTO done_ops_v11 (id, kind, build_id, item_id, status, created_at, updated_at)
  SELECT id, 'item', build_id, item_id, status, created_at, updated_at FROM done_ops;
DROP TABLE done_ops;
ALTER TABLE done_ops_v11 RENAME TO done_ops;
CREATE UNIQUE INDEX done_ops_active ON done_ops(build_id, item_id) WHERE kind = 'item' AND status <> 'undone';
CREATE UNIQUE INDEX done_ops_active_msg ON done_ops(account, gmail_id) WHERE kind = 'message' AND status <> 'undone';

CREATE TABLE build_skipped (
  build_id INTEGER NOT NULL REFERENCES builds(id),
  message_seq INTEGER NOT NULL REFERENCES messages(seq),
  PRIMARY KEY (build_id, message_seq)) STRICT;
