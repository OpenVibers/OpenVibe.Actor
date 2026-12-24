-- phase: expand
-- Forget means forgotten (plan item 19): when a note is deleted, the words the night's tidy kept about it go too.
--
-- From this release every deletion of a note (server/memory/index.js forget) clears actor_memory_changes.detail (the
-- merged text, or why a note was retired) on the changes that name it. This does the same once for notes deleted
-- before it: a change that names a note that no longer exists keeps its ids and loses its words. The note a merge
-- made and an undo then removed is not a deletion by the person, so an undone change keeps its merged text.
--
-- Expand-only: no column, no table, nothing renamed or dropped; no page shows detail, so the previous release runs on.
UPDATE actor_memory_changes c SET detail = NULL
 WHERE c.detail IS NOT NULL
   AND ((c.result_id IS NOT NULL AND c.undone_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM actor_agent_memory m WHERE m.id = c.result_id))
     OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(c.note_ids) = 'array' THEN c.note_ids ELSE '[]'::jsonb END) AS n(id)
                 WHERE NOT EXISTS (SELECT 1 FROM actor_agent_memory m WHERE m.id = n.id)));
