-- phase: expand
-- The ladder's shared work log (plan item 84): peer leads (the person's agents, and the person) append to one
-- log per team; entries are append-only, can be marked disputed by any participant, and are settled (arbitrated)
-- only by the team owner with a written resolution kept beside the entries. Day-team enrollment (#850) names the
-- teams this keys on; the log itself keys on (owner, team_id) text so it needs no FK to that in-flight table.
CREATE TABLE IF NOT EXISTS actor_work_log (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    id text PRIMARY KEY,
    owner text NOT NULL,
    team_id text NOT NULL,
    agent_id text,
    author_kind text NOT NULL CHECK (author_kind IN ('agent', 'person')),
    text text NOT NULL,
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'disputed', 'settled')),
    resolution text,
    created_at timestamptz NOT NULL,
    settled_at timestamptz
);
CREATE INDEX IF NOT EXISTS actor_work_log_team ON actor_work_log (owner, team_id, seq DESC);
