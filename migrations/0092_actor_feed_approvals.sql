-- phase: expand
-- Plan new 124: a held Feed request (a work-fabric observe record with review.source 'feed') that its owner approved
-- on /me/feed-requests, and the Codes task it started. A record's id is numbered per agent, so a request is its agent
-- and its id together. One row per request, written once its task started (the task's idempotency key makes a second
-- approve, or a retry, start nothing new).
CREATE TABLE IF NOT EXISTS actor_feed_approvals (
    owner TEXT NOT NULL,
    agent_id TEXT NOT NULL REFERENCES actor_agents(id) ON DELETE CASCADE,
    observe_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    approved_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (owner, agent_id, observe_id)
);
