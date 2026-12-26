-- phase: expand
-- Approved routines (plan item 310): the versioned steps a Link replays without a model (the computer plugin's browser
-- routine). Each version of a routine is one row and never changes: its routine is the exact document, its digest the
-- sha256 of the canonical JSON (the Link's own revision id). A version is proposed, then approved by the person; a run's
-- masked receipt marks it worked, or keeps where it stopped. After a not_found or ambiguous stop the person may propose a
-- repair: the next version with only that step's match changed, which waits for their approval like any other. Earlier
-- versions stay, so a version that worked is never lost. No input value and no page text is kept.
-- Expand-only: one new table.
CREATE TABLE IF NOT EXISTS actor_routine_versions (
    id text COLLATE "C" PRIMARY KEY,
    owner text COLLATE "C" NOT NULL,
    agent_id text COLLATE "C" NOT NULL REFERENCES actor_agents (id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    version integer NOT NULL CHECK (version BETWEEN 1 AND 1000000),
    digest text COLLATE "C" NOT NULL,
    routine jsonb NOT NULL,
    state text COLLATE "C" NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'approved')),
    repair_of integer,
    repair_step text COLLATE "C",
    -- A repair's identity (sha256 of its document with the version left out): the same repair kept once, however many
    -- presses arrive at the same moment. Null on a version the Link recorded.
    repair_key text COLLATE "C" CHECK ((repair_of IS NULL) = (repair_key IS NULL)),
    last_hold jsonb,
    approved_at text COLLATE "C",
    worked_at text COLLATE "C",
    created_at text COLLATE "C" NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS actor_routine_versions_one ON actor_routine_versions (owner, agent_id, name, version);
CREATE UNIQUE INDEX IF NOT EXISTS actor_routine_versions_repair ON actor_routine_versions (owner, agent_id, name, repair_of, repair_key) WHERE repair_key IS NOT NULL;
