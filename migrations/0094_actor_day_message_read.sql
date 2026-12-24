-- phase: expand
-- When a run read a message told to the personal Actor (plan 55, the queue on /you). "Read" was task_id set, but
-- task_id is ON DELETE SET NULL and tasks are pruned after 30 days, so a message read a month ago came back as
-- waiting: listed again in the queue with Remove, and fed again to the next run. Unread is now task_id IS NULL AND
-- read_at IS NULL, which also holds for a claim made by the previous release (task_id set, read_at not).
ALTER TABLE actor_day_messages ADD COLUMN read_at text COLLATE "C";
UPDATE actor_day_messages SET read_at = created_at WHERE read_at IS NULL AND (task_id IS NOT NULL OR in_prompt);
