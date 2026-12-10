-- ADR-0019: repo size from discovery (clone vs API collect), collect job counts, and the ETag cache.
ALTER TABLE repositories ADD COLUMN size_kb INTEGER;

CREATE TABLE collect_jobs (
  id               TEXT PRIMARY KEY,
  repo_id          TEXT NOT NULL REFERENCES repositories(id),
  connection_id    TEXT NOT NULL,
  started_at       TEXT NOT NULL,
  finished_at      TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('collected', 'skipped', 'deferred', 'failed')),
  reason           TEXT NOT NULL,
  mode             TEXT NOT NULL CHECK (mode IN ('clone', 'api', 'none')),
  api_calls        INTEGER NOT NULL,
  api_not_modified INTEGER NOT NULL,
  git_requests     INTEGER NOT NULL,
  bytes_fetched    INTEGER NOT NULL,
  duration_ms      INTEGER NOT NULL,
  pushed_at        TEXT,
  head_sha         TEXT,
  not_before       TEXT,
  error            TEXT
);
CREATE INDEX collect_jobs_repo ON collect_jobs (repo_id, status, started_at);

-- key = sha256(url + credential fingerprint); the credential itself is never stored.
CREATE TABLE http_cache (
  key       TEXT PRIMARY KEY,
  etag      TEXT NOT NULL,
  status    INTEGER NOT NULL,
  headers   TEXT NOT NULL CHECK (json_valid(headers)),
  body      BLOB NOT NULL,
  stored_at TEXT NOT NULL
);
