-- phase: expand
-- Forget means forgotten, for the diary too: a diary entry the night's tidy (HO5) writes now names the notes it was
-- written from (note_ids, a JSON array of memory ids), so deleting one of those notes deletes the entry and clears the
-- night's copy of it (server/memory/index.js forget). An entry with no note_ids (written before this release, or by the
-- previous release beside it) is judged by its date instead: it goes when a deleted note of the same agent is older.
--
-- Expand-only: one nullable column. The previous release never writes it and never reads it.
ALTER TABLE actor_memory_diary ADD COLUMN IF NOT EXISTS note_ids jsonb;
