-- Schema version 2: "K návratu" – the reader's personal collection of saved editorial items.
-- Identity is (build_id, item_id) of a published edition. Nothing is copied: the item's text, sources and links are read
-- from the edition's immutable artifacts (view.json bound by view_sha256, input.json and prepared.json of the build).
-- Retention: a build referenced here, its artifacts and the message rows behind them must be kept (the FOREIGN KEY blocks
-- deleting the build row; any future artifact cleanup must skip builds that appear in saved_items).
-- Removing a row only cancels the save; it never touches messages, builds, feedback or artifacts.

CREATE TABLE saved_items (
  id INTEGER PRIMARY KEY,                           -- monotone: newest save first, also among equal saved_at
  build_id INTEGER NOT NULL REFERENCES builds(id),
  item_id TEXT NOT NULL,
  view_sha256 TEXT NOT NULL,                        -- the exact view artifact the item belongs to
  saved_at INTEGER NOT NULL,
  UNIQUE (build_id, item_id)) STRICT;
CREATE INDEX saved_items_order ON saved_items(saved_at DESC, id DESC);
