-- phase: expand
-- A retried append to the shared work log (0091) must not write a second line: the log is append-only, so a
-- duplicate from a double click or a network retry could never be taken back. A caller names its append with an
-- idempotency key; the same key from the same owner answers with the line already written.
ALTER TABLE actor_work_log ADD COLUMN IF NOT EXISTS idem_key text;
CREATE UNIQUE INDEX IF NOT EXISTS actor_work_log_idem ON actor_work_log (owner, idem_key) WHERE idem_key IS NOT NULL;
