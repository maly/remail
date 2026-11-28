-- Schema version 7 (26. 11. 2026): ReMail V0.2 "Vysvětli" – explanations of terms of an editorial item and answers to the
-- reader's own questions, from the editor's model through the OpenRouter runner, policy and budget (kind 'explain').
-- Zadání .devdoc/ReMail_V0.2_Vysvetli_zadani.md.
--
-- 1. budget_ledger and model_calls accept the call kind 'explain'. SQLite cannot widen a CHECK constraint in place: both
--    tables are rebuilt with the documented procedure (new table, copy, drop, rename) while foreign keys are off
--    (db.ts runs this migration with foreign_keys = OFF and checks PRAGMA foreign_key_check before committing).
--    Columns, ids and indexes stay exactly as they were.
-- 2. explanations: one row per (item, kind, normalized subject). A stored answer is shown again without a model call;
--    a failed one may be generated again (the same row, a new call). Bound to the item identity (build_id, item_id) like
--    saved_items and research; removed once the item can no longer be opened (edition past EDITION_TTL_H and not saved).
--    answer = model output (Czech prose), never mail text; the exact model input is the call's request.json artifact.

CREATE TABLE budget_ledger_v7 (
  id INTEGER PRIMARY KEY, day TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('editor','segmenter','jev','rerun','explain')),
  reserved_micro INTEGER NOT NULL, actual_micro INTEGER,
  status TEXT NOT NULL CHECK (status IN ('open','settled','unknown')),
  cost_source TEXT CHECK (cost_source IN ('billed','computed','zero')), overrun INTEGER NOT NULL DEFAULT 0,
  boot_id TEXT NOT NULL, created_at INTEGER NOT NULL, settled_at INTEGER) STRICT;
INSERT INTO budget_ledger_v7 (id, day, kind, reserved_micro, actual_micro, status, cost_source, overrun, boot_id, created_at, settled_at)
  SELECT id, day, kind, reserved_micro, actual_micro, status, cost_source, overrun, boot_id, created_at, settled_at FROM budget_ledger;
DROP TABLE budget_ledger;
ALTER TABLE budget_ledger_v7 RENAME TO budget_ledger;
CREATE INDEX budget_day ON budget_ledger(day, status);

CREATE TABLE model_calls_v7 (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('editor','segmenter','jev','rerun','explain')),
  build_id INTEGER REFERENCES builds(id), rerun_id INTEGER REFERENCES reruns(id), message_seq INTEGER REFERENCES messages(seq),
  provider TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL, config_sha256 TEXT NOT NULL,
  request_path TEXT, request_sha256 TEXT, raw_path TEXT, output_path TEXT,
  status TEXT NOT NULL CHECK (status IN ('started','ok','http_error','transport_error','timeout','aborted','truncated',
    'invalid_json','policy_denied','budget_denied','interrupted','late')),
  error TEXT, http_status INTEGER, stop_reason TEXT, served_model TEXT, served_provider TEXT, service_tier TEXT,
  boot_id TEXT NOT NULL, started_at INTEGER NOT NULL, first_token_at INTEGER, finished_at INTEGER,
  input_tokens INTEGER, cached_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
  cost_micro INTEGER, budget_id INTEGER REFERENCES budget_ledger(id)) STRICT;
INSERT INTO model_calls_v7 (id, kind, build_id, rerun_id, message_seq, provider, model, endpoint, config_sha256, request_path,
    request_sha256, raw_path, output_path, status, error, http_status, stop_reason, served_model, served_provider, service_tier,
    boot_id, started_at, first_token_at, finished_at, input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_micro, budget_id)
  SELECT id, kind, build_id, rerun_id, message_seq, provider, model, endpoint, config_sha256, request_path,
    request_sha256, raw_path, output_path, status, error, http_status, stop_reason, served_model, served_provider, service_tier,
    boot_id, started_at, first_token_at, finished_at, input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_micro, budget_id
  FROM model_calls;
DROP TABLE model_calls;
ALTER TABLE model_calls_v7 RENAME TO model_calls;
CREATE INDEX calls_kind_time ON model_calls(kind, started_at);

CREATE TABLE explanations (
  id INTEGER PRIMARY KEY,
  build_id INTEGER NOT NULL REFERENCES builds(id),
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('term','question')),
  subject TEXT NOT NULL,                            -- the term or the question as sent to the model
  subject_key TEXT NOT NULL,                        -- normalized subject (case, whitespace): "the same" term or question
  status TEXT NOT NULL CHECK (status IN ('running','ok','failed')),
  error TEXT,                                       -- technical code only, never content
  answer TEXT,
  needs_current_info INTEGER NOT NULL DEFAULT 0,
  call_id INTEGER REFERENCES model_calls(id),       -- the last call (a regenerated failure points to the new one)
  prompt_version TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (build_id, item_id, kind, subject_key)) STRICT;
