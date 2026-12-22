-- phase: expand
-- Plan 246: each child on the assignment tree holds a grant that is a subset of its parent's: the tools it may use,
-- the files or folders it may touch and its own budget cap. A null column means "everything the parent had" (on a
-- root: everything the task holds), so every existing row keeps its meaning and the old release ignores the columns.
ALTER TABLE actor_assignments ADD COLUMN IF NOT EXISTS grant_tools jsonb;
ALTER TABLE actor_assignments ADD COLUMN IF NOT EXISTS grant_files jsonb;
ALTER TABLE actor_assignments ADD COLUMN IF NOT EXISTS grant_budget_usd double precision;
