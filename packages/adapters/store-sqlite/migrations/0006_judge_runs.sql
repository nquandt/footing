-- The judge is an Agent Plane run (docs/specs/agent-tasks.md#judge-footing-judge, 2026-12-09). A usage row per run
-- submitted, for the daily run cap (agent.judge.dailyRunCap). A run on GitHub Copilot may report no tokens and has
-- no USD price, so the token counts become nullable, and each row keeps the host's run id.
CREATE TABLE usage_records_new (
  id             TEXT PRIMARY KEY,
  at             TEXT NOT NULL,
  purpose        TEXT NOT NULL,
  definition     TEXT NOT NULL,
  provider       TEXT NOT NULL,
  model          TEXT NOT NULL,
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  cost_usd       REAL,
  run_id         TEXT,
  repo_id        TEXT,
  check_id       TEXT,
  correlation_id TEXT
);
INSERT INTO usage_records_new (id, at, purpose, definition, provider, model, input_tokens, output_tokens, cost_usd,
  repo_id, check_id, correlation_id)
  SELECT id, at, purpose, definition, provider, model, input_tokens, output_tokens, cost_usd, repo_id, check_id,
    correlation_id FROM usage_records;
DROP TABLE usage_records;
ALTER TABLE usage_records_new RENAME TO usage_records;
CREATE INDEX usage_records_at ON usage_records (at);
