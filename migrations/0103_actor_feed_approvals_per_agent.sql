-- phase: expand
-- Plan new 124: a work-fabric observe record's id is numbered per agent (fabric/engine.js recordObserve: observe_1,
-- observe_2, …), so a held Feed request is its agent and its record id together. Keyed by owner and record id alone,
-- a person's two agents holding observe_1 shared one approval: approving one answered the other as already approved.
-- Every existing row stays unique under the wider key, so nothing is rewritten.
ALTER TABLE actor_feed_approvals DROP CONSTRAINT IF EXISTS actor_feed_approvals_pkey;
ALTER TABLE actor_feed_approvals ADD PRIMARY KEY (owner, agent_id, observe_id);
