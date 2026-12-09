CREATE TABLE IF NOT EXISTS users (
  hwid TEXT PRIMARY KEY,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  version TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_last_seen ON users (last_seen);
