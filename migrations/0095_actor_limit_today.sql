-- phase: expand
-- Plan item 250: when today's money or minutes limit stops a personal Actor, /you asks whether to raise that one limit
-- for today. The answer is kept here for one UTC day: { day, usd?, minutes?, quiet?: ['usd'|'minutes'] }. A raise is
-- the day's limit, never the saved one; a new day, or a change to the saved limits, clears it.
ALTER TABLE actors ADD COLUMN IF NOT EXISTS limit_today jsonb;
