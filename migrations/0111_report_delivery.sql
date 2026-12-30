-- phase: expand
-- Session reports (server/report.js). A pending delivery is a mark on the task row itself, written by the same
-- UPDATE that ends the task: it can never fail on its own after the task's events and notices went out, and
-- erasing the task erases it. Nothing here is task content or a cached sharing decision.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS report_due_at timestamptz;
-- Nullable: a row written from a whole-record copy (jsonb_populate_record), as the conversation tests do, names no
-- attempts, and a null counts as none (server/tasks/store.js reads and bumps it with COALESCE).
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS report_attempts integer DEFAULT 0;
CREATE INDEX IF NOT EXISTS tasks_report_due ON tasks (report_due_at, id) WHERE report_due_at IS NOT NULL;

-- A copy OpenVibe.Report may hold: written before every POST, kept until Report confirms that the copy matches
-- the task's sharing or that it withdrew it. The widest audience ever sent, keyed by the opaque task id only:
-- no owner and no foreign key, so it outlives the task's erasure until the copy is withdrawn.
CREATE TABLE IF NOT EXISTS report_copies (
    task_id         text COLLATE "C" PRIMARY KEY,
    audience        text COLLATE "C" NOT NULL CHECK (audience IN ('public', 'link')),
    attempts        integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS report_copies_due ON report_copies (next_attempt_at, task_id);
