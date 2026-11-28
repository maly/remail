-- Schema version 10 (28. 11. 2026): ReMail V0.2 "Odhlášení newsletteru" – the unsubscribe link of a source message,
-- detected locally from the original before masking (engine/src/text/unsubscribe.ts). Zadání
-- .devdoc/ReMail_V0.2_Odhlaseni_newsletteru_zadani.md.
--
-- message_unsubscribe: one row per message whose original was examined (by the sync, or by a build that read the originals
--   for links). link_id = HMAC-SHA256 of the target under link-hmac.key (like links of the HTML part); the target itself
--   is never stored – it often carries a personal token – and is read again from the original on the reader's click.
--   link_id IS NULL = nothing found. source: header (List-Unsubscribe) | html | text. version = UNSUBSCRIBE_VERSION.
-- No mail text here.

CREATE TABLE message_unsubscribe (
  seq INTEGER PRIMARY KEY REFERENCES messages(seq),
  link_id TEXT,
  source TEXT CHECK (source IN ('header','html','text')),
  version INTEGER NOT NULL,
  detected_at INTEGER NOT NULL,
  CHECK ((link_id IS NULL) = (source IS NULL))) STRICT;
