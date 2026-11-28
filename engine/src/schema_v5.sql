-- Schema version 5 (26. 11. 2026): persistent item numbers ("Položka #123").
--   no       global number of an editorial item; AUTOINCREMENT, so a number is never reused (not even after a delete)
--   build_id the published build (edition) the item belongs to
--   item_id  view item id inside that edition (e.g. 'dalsi.7')
-- Numbers are assigned in the publication transaction in the order the edition shows its items. Editions published before
-- v5 are numbered at start (numberPublishedItems) in build order. view.json is never rewritten: the number is attached
-- when an edition or a saved item is read.

CREATE TABLE item_numbers (
  no INTEGER PRIMARY KEY AUTOINCREMENT,
  build_id INTEGER NOT NULL REFERENCES builds(id),
  item_id TEXT NOT NULL,
  UNIQUE (build_id, item_id)
) STRICT;
