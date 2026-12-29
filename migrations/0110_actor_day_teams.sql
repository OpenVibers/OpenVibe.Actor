-- phase: expand
CREATE TABLE actor_day_teams (
    id text COLLATE "C" PRIMARY KEY,
    actor_id text COLLATE "C" NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
    owner text COLLATE "C" NOT NULL,
    name text NOT NULL,
    created_at text COLLATE "C" NOT NULL,
    UNIQUE (id, owner)
);
CREATE INDEX actor_day_teams_owner ON actor_day_teams(owner,created_at);
-- team_owner repeats the team's owner (held equal by the foreign key) so a person's export and erasure can name the
-- rosters they enrolled by a column of this table, not only by the team's cascade.
CREATE TABLE actor_day_team_members (
    team_id text COLLATE "C" NOT NULL,
    team_owner text COLLATE "C" NOT NULL,
    subject text COLLATE "C" NOT NULL,
    added_at text COLLATE "C" NOT NULL,
    PRIMARY KEY (team_id, subject),
    FOREIGN KEY (team_id, team_owner) REFERENCES actor_day_teams(id, owner) ON DELETE CASCADE
);
CREATE INDEX actor_day_team_members_subject ON actor_day_team_members(subject);
CREATE INDEX actor_day_team_members_owner ON actor_day_team_members(team_owner);
