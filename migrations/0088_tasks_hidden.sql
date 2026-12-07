-- phase: expand
-- A person removes a chat or a task from their own lists (2026-12-07: nothing on Your tasks or in the chat's sidebar could be removed). The rows stay
-- until their 30 days are over, so Undo works and what was spent still adds up.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS hidden_at timestamptz;
