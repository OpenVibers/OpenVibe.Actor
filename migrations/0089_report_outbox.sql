-- phase: expand
-- Delivery references only: never keep another copy of task content or its audience.
CREATE TABLE IF NOT EXISTS report_outbox (
    task_id         text COLLATE "C" PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    attempts        integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS report_outbox_due ON report_outbox (next_attempt_at, task_id);
