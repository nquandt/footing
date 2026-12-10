-- Suggestions (opportunities), one per (repo, topic), and the audit log (docs/specs/storage.md).
CREATE TABLE suggestions (
  id                       TEXT PRIMARY KEY,
  repo_id                  TEXT NOT NULL REFERENCES repositories(id),
  topic_id                 TEXT NOT NULL,
  check_ids                TEXT NOT NULL CHECK (json_valid(check_ids)),
  state                    TEXT NOT NULL CHECK (state IN ('open', 'snoozed', 'wont_adopt', 'proposed', 'pr_open', 'done', 'declined', 'resolved')),
  state_reason             TEXT,
  snoozed_until            TEXT,
  assignee_id              TEXT,
  first_seen_assessment_id TEXT NOT NULL,
  last_seen_assessment_id  TEXT NOT NULL,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  UNIQUE (repo_id, topic_id)
);
CREATE INDEX suggestions_state ON suggestions (state, topic_id);

CREATE TABLE audit_events (
  id     TEXT PRIMARY KEY,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  data   TEXT NOT NULL CHECK (json_valid(data)),
  at     TEXT NOT NULL
);
CREATE INDEX audit_events_target ON audit_events (target, at);
