-- phase: expand
-- One immutable approval/draft per fabric work identity; ordinary approvals keep a NULL key.
ALTER TABLE actor_approvals ADD COLUMN fabric_reply_key text COLLATE "C";
ALTER TABLE actor_approvals ADD CONSTRAINT actor_approvals_fabric_reply_key
    UNIQUE (owner, agent_id, fabric_reply_key);
