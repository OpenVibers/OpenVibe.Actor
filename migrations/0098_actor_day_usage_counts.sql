-- phase: expand
-- The scorecard (A8) reads the daily ledger: spend sits on the UTC day it was charged, and each run's start and
-- each model switch is counted on its own UTC day. Pruning a task (30 days) deletes its run row and its switches;
-- these counts stay, as its spend does.
ALTER TABLE actor_day_usage ADD COLUMN runs integer NOT NULL DEFAULT 0;
ALTER TABLE actor_day_usage ADD COLUMN model_switches integer NOT NULL DEFAULT 0;
-- The runs and switches still kept are counted once, on their own day.
INSERT INTO actor_day_usage (actor_id, goal_id, owner, day, usd, active_ms, runs)
    SELECT actor_id, goal_id, owner, day, 0, 0, count(*) FROM actor_day_runs GROUP BY actor_id, goal_id, owner, day
    ON CONFLICT (goal_id, day) DO UPDATE SET runs = EXCLUDED.runs;
INSERT INTO actor_day_usage (actor_id, goal_id, owner, day, usd, active_ms, model_switches)
    SELECT r.actor_id, r.goal_id, r.owner, left(e->>'at', 10), 0, 0, count(*)
    FROM actor_day_runs r, jsonb_array_elements(CASE WHEN jsonb_typeof(r.model_switches) = 'array' THEN r.model_switches ELSE '[]'::jsonb END) e
    WHERE e->>'at' IS NOT NULL GROUP BY r.actor_id, r.goal_id, r.owner, left(e->>'at', 10)
    ON CONFLICT (goal_id, day) DO UPDATE SET model_switches = EXCLUDED.model_switches;
-- A run or a switch pruned before this upgrade left its spend in the ledger but no count, and a parked task's switch
-- may sit on any day up to its prune: for every actor that existed here, runs and switches are only complete from the
-- UTC day after the upgrade. The scorecard marks a window starting earlier as incomplete. An actor made after this
-- has no pruned past: NULL, complete.
ALTER TABLE actors ADD COLUMN counts_from text COLLATE "C";
UPDATE actors SET counts_from = to_char((now() AT TIME ZONE 'UTC') + interval '1 day', 'YYYY-MM-DD');
