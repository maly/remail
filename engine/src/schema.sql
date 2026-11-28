-- ReMail Engine schema, version 1 (architecture doc §5). Applied by db.ts migrations.
-- Times are INTEGER ms UTC, money INTEGER µUSD, Gmail historyId TEXT. All tables STRICT.

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;  -- schema_version, instance {bootId, heartbeatAt}

CREATE TABLE accounts (
  account TEXT PRIMARY KEY, history_id TEXT, cursor_set_at INTEGER,
  status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown','ok','error','needs_reauth')),
  error TEXT, last_attempt_at INTEGER, last_ok_at INTEGER, last_rescan_at INTEGER) STRICT;

CREATE TABLE messages (
  seq INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(account), gmail_id TEXT NOT NULL,
  internal_date INTEGER NOT NULL, ingested_at INTEGER NOT NULL,
  ingest_via TEXT NOT NULL CHECK (ingest_via IN ('history','rescan')),
  state TEXT NOT NULL CHECK (state IN ('pending','processed','processed_t20','historical')),
  processed_build INTEGER REFERENCES builds(id), state_at INTEGER NOT NULL,
  UNIQUE (account, gmail_id), CHECK ((state = 'processed') = (processed_build IS NOT NULL))) STRICT;
CREATE INDEX messages_pending ON messages(internal_date) WHERE state = 'pending';

CREATE TABLE message_content (                      -- plain text BEFORE masking; protected like the original
  seq INTEGER PRIMARY KEY REFERENCES messages(seq),
  status TEXT NOT NULL CHECK (status IN ('ok','retrying','failed')),
  from_hdr TEXT, subject TEXT NOT NULL, body TEXT,  -- subject from metadata even when getFull fails
  text_extraction_version INTEGER, error TEXT, attempts INTEGER NOT NULL, fetched_at INTEGER) STRICT;

CREATE TABLE bootstrap (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL CHECK (status IN ('imported','scanned','resolved')),
  activation_from INTEGER NOT NULL,                 -- 2026-11-16T06:00Z, lower bound of every rescan
  t20_sources_json TEXT NOT NULL, scanned_at INTEGER, report_path TEXT, report_sha256 TEXT,
  boundary INTEGER, boundary_counts_json TEXT, resolved_at INTEGER) STRICT;
CREATE TABLE bootstrap_marks (account TEXT NOT NULL, gmail_id TEXT NOT NULL, internal_date INTEGER NOT NULL,
  corpus TEXT NOT NULL, PRIMARY KEY (account, gmail_id)) STRICT;

CREATE TABLE budget_ledger (
  id INTEGER PRIMARY KEY, day TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('editor','segmenter','jev','rerun')),
  reserved_micro INTEGER NOT NULL, actual_micro INTEGER,
  status TEXT NOT NULL CHECK (status IN ('open','settled','unknown')),
  cost_source TEXT CHECK (cost_source IN ('billed','computed','zero')), overrun INTEGER NOT NULL DEFAULT 0,
  boot_id TEXT NOT NULL, created_at INTEGER NOT NULL, settled_at INTEGER) STRICT;
CREATE INDEX budget_day ON budget_ledger(day, status);

CREATE TABLE model_calls (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('editor','segmenter','jev','rerun')),
  build_id INTEGER REFERENCES builds(id), rerun_id INTEGER REFERENCES reruns(id), message_seq INTEGER REFERENCES messages(seq),
  provider TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL, config_sha256 TEXT NOT NULL,
  request_path TEXT, request_sha256 TEXT, raw_path TEXT, output_path TEXT,
  status TEXT NOT NULL CHECK (status IN ('started','ok','http_error','transport_error','timeout','aborted','truncated',
    'invalid_json','policy_denied','budget_denied','interrupted','late')),
  error TEXT, http_status INTEGER, stop_reason TEXT, served_model TEXT, served_provider TEXT, service_tier TEXT,
  boot_id TEXT NOT NULL, started_at INTEGER NOT NULL, first_token_at INTEGER, finished_at INTEGER,
  input_tokens INTEGER, cached_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
  cost_micro INTEGER, budget_id INTEGER REFERENCES budget_ledger(id)) STRICT;
CREATE INDEX calls_kind_time ON model_calls(kind, started_at);

CREATE TABLE jev_results (                          -- append-only; the latest 'ok' row is authoritative
  id INTEGER PRIMARY KEY, message_seq INTEGER NOT NULL REFERENCES messages(seq), call_id INTEGER NOT NULL REFERENCES model_calls(id),
  status TEXT NOT NULL CHECK (status IN ('ok','error')), jev_input_version INTEGER NOT NULL,
  message_type TEXT, multiple_topics TEXT, answers_json TEXT, created_at INTEGER NOT NULL) STRICT;
CREATE INDEX jev_by_msg ON jev_results(message_seq, id);

CREATE TABLE segmentations (                        -- cache; 'ok' only after strict validation
  input_sha256 TEXT NOT NULL, config_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok','invalid','error')), blocks INTEGER NOT NULL,
  cuts_json TEXT, errors_json TEXT, call_id INTEGER REFERENCES model_calls(id), created_at INTEGER NOT NULL,
  PRIMARY KEY (input_sha256, config_sha256)) STRICT;

CREATE TABLE builds (
  id INTEGER PRIMARY KEY, trigger TEXT NOT NULL CHECK (trigger IN ('scheduled','adhoc')), slot_utc INTEGER,
  status TEXT NOT NULL CHECK (status IN ('building','empty','failed','published')),
  phase TEXT NOT NULL, boot_id TEXT NOT NULL,
  started_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL, finished_at INTEGER, published_at INTEGER,
  fail_reason TEXT CHECK (fail_reason IN ('timeout','editor_error','truncated','invalid_output','input_too_large',
    'budget_exhausted','policy_denied','interrupted','integrity_error','internal')),
  fail_detail TEXT, snapshot_count INTEGER, unavailable_count INTEGER, incomplete INTEGER NOT NULL DEFAULT 0,
  artifact_dir TEXT, config_sha256 TEXT, input_sha256 TEXT, output_sha256 TEXT, view_sha256 TEXT,
  assembler_version INTEGER, editor_call_id INTEGER REFERENCES model_calls(id), timings_json TEXT) STRICT;
CREATE UNIQUE INDEX one_active_build ON builds(status) WHERE status = 'building';   -- build lock: at most one active build
CREATE INDEX builds_published ON builds(published_at) WHERE status = 'published';

CREATE TABLE build_messages (build_id INTEGER NOT NULL REFERENCES builds(id), message_seq INTEGER NOT NULL REFERENCES messages(seq),
  ref_n INTEGER NOT NULL, PRIMARY KEY (build_id, message_seq), UNIQUE (build_id, ref_n)) STRICT;
CREATE TABLE build_accounts (build_id INTEGER NOT NULL REFERENCES builds(id), account TEXT NOT NULL, synced INTEGER NOT NULL,
  status TEXT NOT NULL, error TEXT, history_id TEXT, last_ok_at INTEGER, PRIMARY KEY (build_id, account)) STRICT;

CREATE TABLE schedule_slots (slot_utc INTEGER PRIMARY KEY, label TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('started','skipped_busy','skipped_bootstrap','missed')),
  build_id INTEGER REFERENCES builds(id), decided_at INTEGER NOT NULL) STRICT;

CREATE TABLE reruns (id INTEGER PRIMARY KEY, build_id INTEGER NOT NULL REFERENCES builds(id), override_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','ok','invalid','failed')), call_id INTEGER REFERENCES model_calls(id),
  artifact_dir TEXT, output_sha256 TEXT, view_sha256 TEXT, created_at INTEGER NOT NULL, finished_at INTEGER) STRICT;

CREATE TABLE feedback (id INTEGER PRIMARY KEY, build_id INTEGER NOT NULL REFERENCES builds(id),
  type TEXT NOT NULL CHECK (type IN ('missing','underrated','overrated','factual_error')),
  item_id TEXT, source_ref TEXT, comment TEXT,
  config_sha256 TEXT NOT NULL, input_sha256 TEXT NOT NULL, output_sha256 TEXT NOT NULL, view_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK ((type = 'missing') = (source_ref IS NOT NULL AND item_id IS NULL)),
  CHECK (type = 'missing' OR item_id IS NOT NULL)) STRICT;
