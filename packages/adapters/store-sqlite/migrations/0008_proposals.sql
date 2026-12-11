-- Proposals and their agent runs (Phase 3, docs/specs/agent-tasks.md#propose-footing-proposer). A proposal's body
-- (files, diff, explanation, checks, pull request) is one JSON document; the columns are what lists and limits filter
-- on. The owner is a mode plus an optional subject (on-behalf-of + the person's Entra object id, service, or a later
-- mode such as a team agent), never a person by assumption.
CREATE TABLE proposals (
  id            TEXT PRIMARY KEY,
  repo_id       TEXT NOT NULL REFERENCES repositories(id),
  topic_id      TEXT NOT NULL,
  suggestion_id TEXT,
  requested_by  TEXT NOT NULL,
  owner_mode    TEXT NOT NULL,
  owner_subject TEXT,
  status        TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  doc           TEXT NOT NULL CHECK (json_valid(doc))
);
CREATE INDEX proposals_repo ON proposals (repo_id, created_at);
CREATE INDEX proposals_status ON proposals (status, updated_at);
CREATE INDEX proposals_requested_by ON proposals (requested_by, created_at);

-- One row per run submitted for a proposal (draft or apply). The id is the idempotency key; the request is kept so a
-- restart submits the same body again.
CREATE TABLE agent_runs (
  id              TEXT PRIMARY KEY,
  proposal_id     TEXT NOT NULL REFERENCES proposals(id),
  purpose         TEXT NOT NULL CHECK (purpose IN ('draft', 'apply')),
  owner_mode      TEXT NOT NULL,
  owner_subject   TEXT,
  agent           TEXT NOT NULL,
  persona         TEXT NOT NULL,
  definition      TEXT NOT NULL,
  request         TEXT NOT NULL CHECK (json_valid(request)),
  external_run_id TEXT,
  status          TEXT NOT NULL,
  poll_count      INTEGER NOT NULL DEFAULT 0,
  next_poll_at    TEXT NOT NULL,
  deadline_at     TEXT,
  output          TEXT CHECK (output IS NULL OR json_valid(output)),
  error_code      TEXT,
  error_message   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX agent_runs_proposal ON agent_runs (proposal_id, created_at);
CREATE INDEX agent_runs_status ON agent_runs (status, next_poll_at);
