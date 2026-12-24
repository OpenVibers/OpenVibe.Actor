-- phase: expand
-- Review the day (plan 125): a run keeps the lane and the goal text it worked on, so editing a goal later does not
-- rewrite what an earlier day's review says ran. Earlier runs take them from their own task (the day loop's prompt
-- starts "Work on this standing goal: <text>\nLane: <lane>. Ask before: "). A run whose prompt does not say keeps
-- them unknown (NULL): the goal as it is now may have been edited since, so it is never copied in.
ALTER TABLE actor_day_runs ADD COLUMN IF NOT EXISTS lane text;
ALTER TABLE actor_day_runs ADD COLUMN IF NOT EXISTS goal_text text;
UPDATE actor_day_runs r
    SET lane = substring(t.task from '^Work on this standing goal: .*?\nLane: ([a-z_]+)\. Ask before: '),
        goal_text = substring(t.task from '^Work on this standing goal: (.*?)\nLane: [a-z_]+\. Ask before: ')
    FROM tasks t WHERE t.id = r.task_id AND r.lane IS NULL;
