-- Phase 0.5 tables: inventory and assessment (docs/specs/storage.md#tables-first-cut).
CREATE TABLE connections (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  display_name   TEXT NOT NULL,
  host           TEXT NOT NULL,
  scope          TEXT NOT NULL,
  config         TEXT NOT NULL CHECK (json_valid(config)),
  credential_ref TEXT,
  role           TEXT NOT NULL CHECK (role IN ('reader', 'contributor')),
  enabled        INTEGER NOT NULL
);

CREATE TABLE namespaces (
  id            TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id),
  kind          TEXT NOT NULL,
  path          TEXT NOT NULL,
  external_id   TEXT NOT NULL,
  UNIQUE (connection_id, path)
);

CREATE TABLE repositories (
  id             TEXT PRIMARY KEY,
  key            TEXT NOT NULL UNIQUE,
  external_id    TEXT NOT NULL,
  connection_id  TEXT NOT NULL REFERENCES connections(id),
  namespace_id   TEXT NOT NULL REFERENCES namespaces(id),
  name           TEXT NOT NULL,
  path           TEXT NOT NULL,
  url            TEXT NOT NULL,
  default_branch TEXT,
  archived       INTEGER NOT NULL,
  disabled       INTEGER NOT NULL,
  fork           INTEGER NOT NULL,
  visibility     TEXT,
  created_at     TEXT,
  pushed_at      TEXT,
  first_seen_at  TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  deleted_at     TEXT
);
CREATE INDEX repositories_connection ON repositories (connection_id);
CREATE INDEX repositories_archived ON repositories (archived);

CREATE TABLE snapshots (
  id                   TEXT PRIMARY KEY,
  repo_id              TEXT NOT NULL REFERENCES repositories(id),
  commit_sha           TEXT,
  collected_at         TEXT NOT NULL,
  fact_catalog_version TEXT NOT NULL,
  collector_versions   TEXT NOT NULL CHECK (json_valid(collector_versions)),
  status               TEXT NOT NULL CHECK (status IN ('collecting', 'complete', 'failed'))
);
CREATE INDEX snapshots_repo ON snapshots (repo_id, collected_at);

CREATE TABLE facts (
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  value       TEXT NOT NULL CHECK (json_valid(value)),
  source      TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  confidence  TEXT,
  PRIMARY KEY (snapshot_id, key)
);
CREATE INDEX facts_key ON facts (key);

CREATE TABLE rulepack_versions (
  pack_id      TEXT NOT NULL,
  version      TEXT NOT NULL,
  digest       TEXT NOT NULL,
  published_at TEXT NOT NULL,
  published_by TEXT NOT NULL,
  active       INTEGER NOT NULL,
  PRIMARY KEY (pack_id, version)
);

CREATE TABLE assessments (
  id             TEXT PRIMARY KEY,
  repo_id        TEXT NOT NULL REFERENCES repositories(id),
  snapshot_id    TEXT NOT NULL REFERENCES snapshots(id),
  pack_id        TEXT NOT NULL,
  pack_version   TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  evaluation     TEXT NOT NULL CHECK (evaluation IN ('canonical', 'policy')),
  policy_digest  TEXT,
  level          INTEGER NOT NULL,
  level_state    TEXT NOT NULL CHECK (level_state IN ('confirmed', 'unconfirmed')),
  summary        TEXT NOT NULL CHECK (json_valid(summary)),
  created_at     TEXT NOT NULL
);
CREATE INDEX assessments_repo ON assessments (repo_id, evaluation, created_at);

CREATE TABLE check_results (
  assessment_id TEXT NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  check_id      TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pass', 'fail', 'warn', 'not_applicable', 'unknown', 'error')),
  reason        TEXT NOT NULL,
  evidence      TEXT NOT NULL CHECK (json_valid(evidence)),
  PRIMARY KEY (assessment_id, check_id)
);
