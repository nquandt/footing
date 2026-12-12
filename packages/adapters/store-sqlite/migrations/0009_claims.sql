-- Claims: the `manual` ownership source (docs/specs/ownership.md). A contributor claims a repo with no declared owner
-- for themselves or one of their teams; a release or an admin's reassignment ends the claim (ended_at, end_reason) and
-- keeps the row as history. At most one active claim per repo.
CREATE TABLE repo_claims (
  id              TEXT PRIMARY KEY,
  repo_id         TEXT NOT NULL REFERENCES repositories(id),
  owner_kind      TEXT NOT NULL CHECK (owner_kind IN ('person', 'team')),
  owner_id        TEXT NOT NULL,
  owner_name      TEXT NOT NULL,
  claimed_by      TEXT NOT NULL,
  claimed_by_name TEXT NOT NULL,
  claimed_at      TEXT NOT NULL,
  ended_at        TEXT,
  ended_by        TEXT,
  end_reason      TEXT CHECK (end_reason IS NULL OR end_reason IN ('released', 'reassigned'))
);
CREATE UNIQUE INDEX repo_claims_active ON repo_claims (repo_id) WHERE ended_at IS NULL;
CREATE INDEX repo_claims_repo ON repo_claims (repo_id, claimed_at);

-- The CODEOWNERS handle (GitHub @login or @org/team, or an e-mail address) a person typed last, per platform, so the
-- next "Claim and draft CODEOWNERS" form is filled in.
CREATE TABLE user_handles (
  user_id    TEXT NOT NULL,
  platform   TEXT NOT NULL,
  handle     TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, platform)
);
