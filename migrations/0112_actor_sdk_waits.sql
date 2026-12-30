-- phase: expand
-- Plan 377: Actor's time waits on openvibe-sdk/events createPgWaits. This is the SDK's own table, exactly as
-- waitsSchema('actor_sdk_waits') writes it (test/waits-sdk.test.js holds the two equal). With ACTOR_WAITS_SDK=1 a time
-- wait is a row here too: the SDK decides once how it ends (Wake now, Stop waiting or its deadline) and keeps
-- actor_waits in step in the same transaction. Off by default; with it off this table is never written.
--
-- owner is the person (user:usr_…), ref the task. Nothing here is a credential; no event payload is ever kept.
-- The http/next_check_ms/checks/last_check columns are the SDK's http waits (since openvibe-sdk 0.256.0); Actor makes none.
-- Expand only: one new table. An older release ignores it.
CREATE TABLE IF NOT EXISTS actor_sdk_waits (
    id          text PRIMARY KEY,
    owner       text NOT NULL,
    ref         text,
    kind        text NOT NULL,
    topic       text,
    from_ms     bigint,
    filter      jsonb NOT NULL DEFAULT '{}',
    deadline_ms bigint NOT NULL,
    on_timeout  text,
    line        text NOT NULL,
    status      text NOT NULL DEFAULT 'waiting',
    woken_by    jsonb,
    created_at  bigint NOT NULL,
    updated_at  bigint NOT NULL,
    finished_at bigint,
    lease_until bigint,
    deliveries  integer NOT NULL DEFAULT 0,
    acked_at    bigint
);
CREATE INDEX IF NOT EXISTS actor_sdk_waits_topic ON actor_sdk_waits (split_part(topic, '.', 1)) WHERE status = 'waiting' AND topic IS NOT NULL;
CREATE INDEX IF NOT EXISTS actor_sdk_waits_due ON actor_sdk_waits (deadline_ms) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS actor_sdk_waits_owner ON actor_sdk_waits (owner, created_at) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS actor_sdk_waits_unacked ON actor_sdk_waits (lease_until) WHERE status <> 'waiting' AND acked_at IS NULL;
ALTER TABLE actor_sdk_waits ADD COLUMN IF NOT EXISTS http jsonb;
ALTER TABLE actor_sdk_waits ADD COLUMN IF NOT EXISTS next_check_ms bigint;
ALTER TABLE actor_sdk_waits ADD COLUMN IF NOT EXISTS checks integer NOT NULL DEFAULT 0;
ALTER TABLE actor_sdk_waits ADD COLUMN IF NOT EXISTS last_check jsonb;
CREATE INDEX IF NOT EXISTS actor_sdk_waits_check ON actor_sdk_waits (next_check_ms) WHERE status = 'waiting' AND kind = 'http';
