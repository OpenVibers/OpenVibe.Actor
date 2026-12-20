-- phase: expand
-- Durable session-report deliveries (item 30, review round 2): the pending report for an ended task is
-- persisted with the terminal transition, carrying the effective sharing audience frozen at that moment.
-- A restarted Actor drains this table; a row is deleted only when Report answers with a confirmed report
-- id. Audience 'unknown' means the sharing record could not be read at the transition — the drain
-- re-resolves it then, and private/people audiences are never sent (Report would widen them).
CREATE TABLE IF NOT EXISTS report_outbox (
    task_id     text PRIMARY KEY,
    payload     jsonb,
    audience    text NOT NULL,
    attempts    integer NOT NULL DEFAULT 0,
    last_error  text,
    created_at  timestamptz NOT NULL DEFAULT now()
);
