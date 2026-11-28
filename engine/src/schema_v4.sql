-- Schema version 4 (sync every 30 s): content retries are paced by time, not by poller passes.
--   last_attempt_at  time of the last getFull attempt for this message (ms); NULL for rows from before v4 = due now.
-- retryContent takes a 'retrying' row only CONTENT_RETRY_INTERVAL_MS after its last attempt, so MAX_CONTENT_ATTEMPTS
-- spans a Gmail outage of tens of minutes whatever SYNC_INTERVAL_S is.

ALTER TABLE message_content ADD COLUMN last_attempt_at INTEGER;
