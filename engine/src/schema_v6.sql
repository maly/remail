-- Schema version 6 (26. 11. 2026): ReMail V0.2 "Zjisti víc" – research of an editorial item on the reader's request.
-- Zadání .devdoc/ReMail_V0.2_Zjisti_vic_zadani.md. Research is bound to an item identity (build_id, item_id) like
-- saved_items; starting one saves the item ("Uloženo na později"). Nothing here is read by builds, Jev or the editor.
--
--   research          one research per item; session_id = the Claude Code session continued with --resume
--   research_turns    every request (initial research, follow-up question, retry): status, structured output, metrics
--   research_ledger   the separate daily research budget (µUSD, API list-price equivalent under OAuth); content-free and
--                     kept when the reader deletes a research, so deleting never frees budget already spent
--
-- research_turns.output_json holds the agent's structured output (public sources, summaries). The exact agent input and
-- the event stream are artifacts under artifacts/research/<research id>/; deleting a research removes its rows, those
-- artifacts, the sandbox and the local Claude Code session. Original mail is never touched.

CREATE TABLE research (
  id INTEGER PRIMARY KEY AUTOINCREMENT,             -- never reused: the id names the sandbox and the agent session dir
  build_id INTEGER NOT NULL REFERENCES builds(id),
  item_id TEXT NOT NULL,
  view_sha256 TEXT NOT NULL,                        -- the exact view artifact the item belongs to
  session_id TEXT,                                  -- set by the first successful turn
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (build_id, item_id)) STRICT;

CREATE TABLE research_ledger (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,                                -- Europe/Prague day of the reservation
  reserved_micro INTEGER NOT NULL,                  -- = --max-budget-usd of the request
  actual_micro INTEGER,                             -- incremental cost of the request (not the session total)
  status TEXT NOT NULL CHECK (status IN ('open','settled','unknown')),
  boot_id TEXT NOT NULL, created_at INTEGER NOT NULL, settled_at INTEGER) STRICT;
CREATE INDEX research_ledger_day ON research_ledger(day, status);

CREATE TABLE research_turns (
  id INTEGER PRIMARY KEY,
  research_id INTEGER NOT NULL REFERENCES research(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('research','followup')),
  question TEXT,                                    -- the follow-up question as sent (after scrubbing); NULL for research
  question_source TEXT CHECK (question_source IN ('suggested','custom')),
  retry_of INTEGER REFERENCES research_turns(id),   -- a retry supersedes the failed turn in the conversation
  status TEXT NOT NULL CHECK (status IN ('queued','running','ok','failed','cancelled','interrupted')),
  error TEXT,                                       -- technical code only, never content
  output_json TEXT,
  session_id TEXT,
  prompt_version TEXT NOT NULL,
  model TEXT, model_version TEXT, cli_version TEXT,
  budget_id INTEGER REFERENCES research_ledger(id),
  max_budget_micro INTEGER NOT NULL,
  cost_micro INTEGER,                               -- incremental API-equivalent cost of this request
  session_cost_micro INTEGER,                       -- cumulative session cost reported by the CLI after this request
  num_turns INTEGER, tools_json TEXT, usage_json TEXT, duration_ms INTEGER, duration_api_ms INTEGER,
  request_path TEXT, request_sha256 TEXT, stream_path TEXT, stream_sha256 TEXT,
  boot_id TEXT NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, spawned_at INTEGER, finished_at INTEGER) STRICT;
CREATE INDEX research_turns_by_research ON research_turns(research_id, id);
-- At most one active request per conversation (no concurrent questions in one research).
CREATE UNIQUE INDEX research_one_active ON research_turns(research_id) WHERE status IN ('queued','running');
