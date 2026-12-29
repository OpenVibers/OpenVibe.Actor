-- phase: expand
-- Plan 249: a turn that comes after a coding task approved on the approvals page (tasks.handoff_note) in its
-- conversation, directly or further down, may repeat that task's answer. A reader the chat was shared with sees no such
-- turn unless they may open the approved one (http/chat-pages.js sharedTurns). That turn is pruned after its 30 days
-- (or deleted) before the turns after it, and its follow-up's parent_id is then NULL (0016, ON DELETE SET NULL): this
-- keeps, on the turn itself, that one came before it, so the boundary holds once the approved turn is gone. Set when a
-- turn is made (tasks/store.js insertTask, from its parent); this marks the turns already made.
--
-- Expand-only: one column with a constant default (no table rewrite) that the previous release never reads; nullable,
-- read as `IS TRUE` only.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS follows_note boolean DEFAULT false;
WITH RECURSIVE after_note AS (
        SELECT c.id FROM tasks c JOIN tasks p ON p.id = c.parent_id WHERE p.handoff_note IS NOT NULL
        UNION
        SELECT c.id FROM tasks c JOIN after_note a ON c.parent_id = a.id
    )
UPDATE tasks SET follows_note = true WHERE id IN (SELECT id FROM after_note) AND follows_note IS NOT TRUE;
