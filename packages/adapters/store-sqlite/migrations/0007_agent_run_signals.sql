-- Run webhooks (docs/specs/agent-tasks.md#webhooks, 2026-12-09). Agent Plane calls Footing's /hooks/agent-runs on each
-- change of a run's status (Standard Webhooks). The server verifies the signature, reads the run, and keeps one row
-- per webhook-id: a repeat delivery (same id) is dropped, and a judge waiting in the assess process reads the newest
-- row of its run to poll early. The status and updatedAt are the run's as read from Agent Plane, not the body's.
CREATE TABLE agent_run_signals (
  webhook_id  TEXT PRIMARY KEY,
  run_id      TEXT NOT NULL,
  status      TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX agent_run_signals_run ON agent_run_signals (run_id, updated_at);
CREATE INDEX agent_run_signals_received ON agent_run_signals (received_at);
