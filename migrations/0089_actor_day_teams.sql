-- phase: expand
CREATE TABLE actor_day_teams (
    id text COLLATE "C" PRIMARY KEY,
    actor_id text COLLATE "C" NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
    owner text COLLATE "C" NOT NULL,
    name text NOT NULL,
    created_at text COLLATE "C" NOT NULL
);
CREATE INDEX actor_day_teams_owner ON actor_day_teams(owner,created_at);
CREATE TABLE actor_day_team_members (
    team_id text COLLATE "C" NOT NULL REFERENCES actor_day_teams(id) ON DELETE CASCADE,
    subject text COLLATE "C" NOT NULL,
    added_at text COLLATE "C" NOT NULL,
    PRIMARY KEY (team_id, subject)
);
