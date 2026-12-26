-- phase: expand
-- Plan new 124: an approved Feed request names the repositories its work touches, one Codes task each. The list is
-- [{ repo, task_id, taken_over_at }] (repo null: a new private repository); task_id stays the first task's id.
ALTER TABLE actor_feed_approvals ADD COLUMN IF NOT EXISTS tasks jsonb;
