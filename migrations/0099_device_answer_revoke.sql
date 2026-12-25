-- phase: expand
-- Plan item 166: a person may take back a one-time photo or location. The answer is erased and this marks when.
ALTER TABLE actor_approvals ADD COLUMN IF NOT EXISTS answer_revoked_at text COLLATE "C";
-- When the asking run heard that it was taken back; null until it has (it is told when it next runs).
ALTER TABLE actor_approvals ADD COLUMN IF NOT EXISTS answer_revoke_told_at text COLLATE "C";
