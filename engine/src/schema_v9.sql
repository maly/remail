-- Schema version 9 (27. 11. 2026): ReMail V0.2 "Kalibrace redakce" – the reader evaluates collected feedback inside
-- ReMail; an analyst model proposes exact changes of the profile or the editor prompt and the engine applies them only
-- after the reader approved them, as new immutable versions. Zadání .devdoc/ReMail_V0.2_Kalibrace_redakce_zadani.md,
-- návrh .devdoc/ReMail_V0.2_Kalibrace_redakce_navrh.md §3.
--
-- 1. budget_ledger and model_calls accept the call kind 'calibrate' (rebuilt like in v7: new table, copy, drop, rename
--    with foreign keys off; db.ts checks PRAGMA foreign_key_check before committing). Columns, ids and indexes unchanged.
-- 2. policy_versions: every version of the two policy documents (doc 'prompt' = editor prompt template, 'profile' = user
--    profile) with its full text and SHA-256. Immutable (triggers). The active version of a document is its newest row.
--    origin 'frozen' = seeded from engine/frozen (frozen_file), 'approved' = applied approved proposals, 'revert' = the
--    text of an older version (revert_of).
-- 3. builds.prompt_version_id / profile_version_id: the versions a build pinned at its start (used by its freeze).
-- 4. calibration_runs: one analysis (at most one 'running'); verdicts per feedback; proposals with their feedback links;
--    policy_version_proposals binds a new version to the approved proposals it applied.
-- No mail text here: the reader's comments stay in feedback; the analyst's masked input is the call's request.json
-- artifact (and calibration/<run>/input.md); summary, reasons and proposals are model output about the policy documents.

CREATE TABLE budget_ledger_v9 (
  id INTEGER PRIMARY KEY, day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('editor','segmenter','jev','rerun','explain','calibrate')),
  reserved_micro INTEGER NOT NULL, actual_micro INTEGER,
  status TEXT NOT NULL CHECK (status IN ('open','settled','unknown')),
  cost_source TEXT CHECK (cost_source IN ('billed','computed','zero')), overrun INTEGER NOT NULL DEFAULT 0,
  boot_id TEXT NOT NULL, created_at INTEGER NOT NULL, settled_at INTEGER) STRICT;
INSERT INTO budget_ledger_v9 (id, day, kind, reserved_micro, actual_micro, status, cost_source, overrun, boot_id, created_at, settled_at)
  SELECT id, day, kind, reserved_micro, actual_micro, status, cost_source, overrun, boot_id, created_at, settled_at FROM budget_ledger;
DROP TABLE budget_ledger;
ALTER TABLE budget_ledger_v9 RENAME TO budget_ledger;
CREATE INDEX budget_day ON budget_ledger(day, status);

CREATE TABLE model_calls_v9 (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('editor','segmenter','jev','rerun','explain','calibrate')),
  build_id INTEGER REFERENCES builds(id), rerun_id INTEGER REFERENCES reruns(id), message_seq INTEGER REFERENCES messages(seq),
  provider TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL, config_sha256 TEXT NOT NULL,
  request_path TEXT, request_sha256 TEXT, raw_path TEXT, output_path TEXT,
  status TEXT NOT NULL CHECK (status IN ('started','ok','http_error','transport_error','timeout','aborted','truncated',
    'invalid_json','policy_denied','budget_denied','interrupted','late')),
  error TEXT, http_status INTEGER, stop_reason TEXT, served_model TEXT, served_provider TEXT, service_tier TEXT,
  boot_id TEXT NOT NULL, started_at INTEGER NOT NULL, first_token_at INTEGER, finished_at INTEGER,
  input_tokens INTEGER, cached_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
  cost_micro INTEGER, budget_id INTEGER REFERENCES budget_ledger(id)) STRICT;
INSERT INTO model_calls_v9 (id, kind, build_id, rerun_id, message_seq, provider, model, endpoint, config_sha256, request_path,
    request_sha256, raw_path, output_path, status, error, http_status, stop_reason, served_model, served_provider, service_tier,
    boot_id, started_at, first_token_at, finished_at, input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_micro, budget_id)
  SELECT id, kind, build_id, rerun_id, message_seq, provider, model, endpoint, config_sha256, request_path,
    request_sha256, raw_path, output_path, status, error, http_status, stop_reason, served_model, served_provider, service_tier,
    boot_id, started_at, first_token_at, finished_at, input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_micro, budget_id
  FROM model_calls;
DROP TABLE model_calls;
ALTER TABLE model_calls_v9 RENAME TO model_calls;
CREATE INDEX calls_kind_time ON model_calls(kind, started_at);

CREATE TABLE policy_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc TEXT NOT NULL CHECK (doc IN ('prompt','profile')),
  label TEXT NOT NULL UNIQUE,                       -- editor.system.v5, profile-V4, editor.system.v6 …
  text TEXT NOT NULL,                               -- the full text of the document
  sha256 TEXT NOT NULL,                             -- SHA-256 of the UTF-8 text (verified whenever a build uses it)
  parent_id INTEGER REFERENCES policy_versions(id), -- the version that was active when this one was created
  origin TEXT NOT NULL CHECK (origin IN ('frozen','approved','revert')),
  frozen_file TEXT UNIQUE,                          -- origin 'frozen': the file of engine/frozen
  revert_of INTEGER REFERENCES policy_versions(id), -- origin 'revert': the version whose text it restores
  created_at INTEGER NOT NULL,
  CHECK ((origin = 'frozen') = (frozen_file IS NOT NULL)),
  CHECK ((origin = 'revert') = (revert_of IS NOT NULL))) STRICT;
CREATE INDEX policy_versions_doc ON policy_versions(doc, id);
CREATE TRIGGER policy_versions_no_update BEFORE UPDATE ON policy_versions
  BEGIN SELECT RAISE(ABORT, 'policy versions are immutable'); END;
CREATE TRIGGER policy_versions_no_delete BEFORE DELETE ON policy_versions
  BEGIN SELECT RAISE(ABORT, 'policy versions are immutable'); END;

ALTER TABLE builds ADD COLUMN prompt_version_id INTEGER REFERENCES policy_versions(id);
ALTER TABLE builds ADD COLUMN profile_version_id INTEGER REFERENCES policy_versions(id);

CREATE TABLE calibration_runs (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('running','ok','failed')),
  error TEXT,                                       -- technical code only, never content
  summary TEXT,                                     -- the analyst's summary (model output)
  call_id INTEGER REFERENCES model_calls(id),
  analyst_prompt TEXT NOT NULL,                     -- calibrate.system.v1
  analyst_prompt_sha256 TEXT NOT NULL,
  prompt_version_id INTEGER NOT NULL REFERENCES policy_versions(id),    -- active versions the analysis saw
  profile_version_id INTEGER NOT NULL REFERENCES policy_versions(id),
  feedback_ids_json TEXT NOT NULL,                  -- feedback the analysis took, in input order
  discarded_json TEXT,                              -- proposals refused by validation: [{ title, reason }]
  input_path TEXT, input_sha256 TEXT,               -- the analyst's user message (masked, after TextPipeline)
  boot_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER) STRICT;
CREATE UNIQUE INDEX calibration_one_running ON calibration_runs(status) WHERE status = 'running';

-- The valid verdict of a feedback is the newest one from an 'ok' run that the reader did not dismiss (reopen).
CREATE TABLE calibration_verdicts (
  run_id INTEGER NOT NULL REFERENCES calibration_runs(id),
  feedback_id INTEGER NOT NULL REFERENCES feedback(id),
  conclusion TEXT NOT NULL CHECK (conclusion IN ('profile','prompt','both','no_change')),
  reason TEXT NOT NULL,
  confirmed_at INTEGER,                             -- 'no_change' confirmed by the reader
  dismissed_at INTEGER,                             -- the reader disagreed and asked for a new analysis
  PRIMARY KEY (run_id, feedback_id)) STRICT;
CREATE INDEX calibration_verdicts_feedback ON calibration_verdicts(feedback_id, run_id);

CREATE TABLE calibration_proposals (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES calibration_runs(id),
  doc TEXT NOT NULL CHECK (doc IN ('prompt','profile')),
  base_version_id INTEGER NOT NULL REFERENCES policy_versions(id),
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  original TEXT NOT NULL,                           -- exact passage of the base version (occurs exactly once)
  proposed TEXT NOT NULL,                           -- the analyst's wording
  edited TEXT,                                      -- the reader's edit (wins over proposed)
  benefit TEXT NOT NULL,
  risks TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected','applied')),
  reject_reason TEXT,
  decided_at INTEGER,
  applied_version_id INTEGER REFERENCES policy_versions(id),
  rebased_from INTEGER REFERENCES policy_versions(id),   -- the original base version of a rebased proposal
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL) STRICT;

CREATE TABLE calibration_proposal_feedback (
  proposal_id INTEGER NOT NULL REFERENCES calibration_proposals(id),
  feedback_id INTEGER NOT NULL REFERENCES feedback(id),
  PRIMARY KEY (proposal_id, feedback_id)) STRICT;
CREATE INDEX calibration_proposal_feedback_fb ON calibration_proposal_feedback(feedback_id);

CREATE TABLE policy_version_proposals (
  version_id INTEGER NOT NULL REFERENCES policy_versions(id),
  proposal_id INTEGER NOT NULL REFERENCES calibration_proposals(id),
  PRIMARY KEY (version_id, proposal_id)) STRICT;
