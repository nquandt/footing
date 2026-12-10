-- Judge (build plan F2.2, docs/specs/agent-tasks.md#judge-footing-judge).
-- A judgment per cache key: rubric@version, skill@version, agent, provider/model, graded file hashes, fact values.
-- Kept 180 days since the last hit (docs/specs/storage.md#retention).
CREATE TABLE judgment_cache (
  key         TEXT PRIMARY KEY,
  rubric      TEXT NOT NULL,
  skill       TEXT NOT NULL,
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  judgment    TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  last_hit_at TEXT NOT NULL,
  hits        INTEGER NOT NULL DEFAULT 0
);

-- Model usage per call, for the admin lens and agent.dailyBudgetUsd. cost_usd is NULL when no price is configured.
CREATE TABLE usage_records (
  id             TEXT PRIMARY KEY,
  at             TEXT NOT NULL,
  purpose        TEXT NOT NULL,
  definition     TEXT NOT NULL,
  provider       TEXT NOT NULL,
  model          TEXT NOT NULL,
  input_tokens   INTEGER NOT NULL,
  output_tokens  INTEGER NOT NULL,
  cost_usd       REAL,
  repo_id        TEXT,
  check_id       TEXT,
  correlation_id TEXT
);
CREATE INDEX usage_records_at ON usage_records (at);
