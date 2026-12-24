-- phase: expand
-- An answer to an Actor's Ask while it is being made (AW-02): the token of the answer that holds the Ask and since when,
-- so two answers cannot overlap, and which screen steps were tried or confirmed (save_tried_at, saved_at, returned_at), so each is done once
-- and a step that worked is kept when a later one fails.
ALTER TABLE actor_day_asks ADD COLUMN IF NOT EXISTS answering jsonb;
