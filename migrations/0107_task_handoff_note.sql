-- phase: expand
-- Plan 249: a coding task the person approved carries the earlier run's hand-off note exactly as the request froze it
-- (runtime/handoff.js: plan, next step and checked public results; never a private result or a secret). Null for
-- every other task, and pruned with the task after its 30 days.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS handoff_note jsonb;
