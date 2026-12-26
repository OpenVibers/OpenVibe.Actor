-- phase: expand
-- Plan new 124: a held Feed request (a work-fabric observe record with review.source 'feed') that its owner approved
-- on /me/feed-requests, and the Codes task it started. One row per request: the key makes a second approve a no-op.
CREATE TABLE IF NOT EXISTS actor_feed_approvals (
    owner TEXT NOT NULL,
    observe_id TEXT NOT NULL,
    agent_id TEXT NOT NULL REFERENCES actor_agents(id) ON DELETE CASCADE,
    task_id TEXT,
    approved_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (owner, observe_id)
);
