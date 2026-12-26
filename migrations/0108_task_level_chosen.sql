-- phase: expand
-- Plan 249: a coding task approved once runs at full access, and the conversation it joins does not take that on
-- (agents/contacts.js effectiveLevelFor skips a turn an approval started). A level the person then sets for that
-- conversation (the composer's chip, PATCH /api/v1/runs/:id { level }) is theirs, not the yes's: this marks the turns
-- it was written on, so it holds on every turn, the approved one too. False for every row before it.
--
-- Expand-only: one column with a constant default (no table rewrite); the previous release never reads it. Nullable,
-- read as `= true` only: a row copied in whole (jsonb_populate_record, which leaves an unnamed column null) is a level
-- nobody chose, not a failed insert.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS level_chosen boolean DEFAULT false;
