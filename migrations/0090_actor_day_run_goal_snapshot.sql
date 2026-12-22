-- phase: expand
-- Review the day (plan 125): a run keeps the lane and the goal text it worked on, so editing a goal later does not
-- rewrite what an earlier day's review says ran. Earlier runs take them from their own task (the day loop's prompt
-- starts "Work on this standing goal: <text>\nLane: <lane>. Ask before: "), else from the goal as it is now.
ALTER TABLE actor_day_runs ADD COLUMN IF NOT EXISTS lane text;
ALTER TABLE actor_day_runs ADD COLUMN IF NOT EXISTS goal_text text;
UPDATE actor_day_runs r
    SET lane = substring(t.task from '^Work on this standing goal: .*?\nLane: ([a-z_]+)\. Ask before: '),
        goal_text = substring(t.task from '^Work on this standing goal: (.*?)\nLane: [a-z_]+\. Ask before: ')
    FROM tasks t WHERE t.id = r.task_id AND r.lane IS NULL;
UPDATE actor_day_runs r
    SET lane = COALESCE(r.lane, g.lane), goal_text = COALESCE(r.goal_text, g.text)
    FROM actor_day_goals g WHERE g.id = r.goal_id AND (r.lane IS NULL OR r.goal_text IS NULL);
