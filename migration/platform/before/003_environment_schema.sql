-- Additive final personal-environment schema, also safe for the earlier development snapshot.
CREATE TABLE IF NOT EXISTS tool_connection_settings (
  connection_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_connections(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  configuration TEXT NOT NULL CHECK(json_valid(configuration))
) STRICT;
CREATE TABLE IF NOT EXISTS environments (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  notes TEXT NOT NULL,
  configuration TEXT NOT NULL CHECK(json_valid(configuration)),
  connections TEXT NOT NULL CHECK(json_valid(connections)),
  revision INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_id, name)
) STRICT;
CREATE TABLE IF NOT EXISTS instance_environments (
  instance_id TEXT PRIMARY KEY NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  environment_id TEXT NOT NULL
) STRICT;
-- Null is an explicit legacy/no-environment signature, not permission to adopt a new environment.
CREATE TABLE IF NOT EXISTS session_environments (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  environment TEXT CHECK(environment IS NULL OR json_valid(environment))
) STRICT;
CREATE TABLE IF NOT EXISTS environment_audit (
  id INTEGER PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  subject_id TEXT NOT NULL,
  action TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
PRAGMA user_version = 2;
