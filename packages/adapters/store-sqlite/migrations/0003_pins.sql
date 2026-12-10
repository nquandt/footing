-- Pinned repos per person (web app "Your repos").
CREATE TABLE pins (
  user_id    TEXT NOT NULL,
  repo_id    TEXT NOT NULL REFERENCES repositories(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, repo_id)
);
