-- phase: expand
-- S6 session-level read accounting: every worker read of consumed input, mirrored from the
-- fabric aggregate beside the observe and lane-change ledgers (docs/work-fabric.md). Read ids are
-- per-agent (read_<seq> of that agent's own state), so deduplication is scoped (agent_id, id): two
-- agents of one owner each record their own read_1.
CREATE TABLE actor_fabric_reads (
    id text COLLATE "C" NOT NULL,
    agent_id text COLLATE "C" NOT NULL REFERENCES actor_agents(id) ON DELETE CASCADE,
    owner text COLLATE "C" NOT NULL,
    seq bigint NOT NULL,
    ticket_id text COLLATE "C" NOT NULL,
    trigger_ids text[] NOT NULL,
    created_at text COLLATE "C" NOT NULL,
    PRIMARY KEY (agent_id, id)
);
CREATE INDEX actor_fabric_reads_ticket ON actor_fabric_reads(agent_id,owner,ticket_id,seq);
