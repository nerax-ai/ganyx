-- Existing unbound tokens and sessions remain legacy. Never infer an application from an Agent.
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  instance_ids TEXT NOT NULL CHECK(json_valid(instance_ids)),
  created_at INTEGER NOT NULL,
  UNIQUE(owner_id, name)
) STRICT;
CREATE INDEX IF NOT EXISTS applications_owner ON applications(owner_id, created_at, id);
CREATE TABLE IF NOT EXISTS application_tokens (
  token_id TEXT PRIMARY KEY NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL REFERENCES applications(id)
) STRICT;
CREATE INDEX IF NOT EXISTS application_tokens_app ON application_tokens(application_id);
CREATE TABLE IF NOT EXISTS application_sessions (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL REFERENCES applications(id),
  external_user_id TEXT,
  external_session_id TEXT,
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
  CHECK(external_session_id IS NULL OR external_user_id IS NOT NULL),
  UNIQUE(application_id, external_user_id, external_session_id)
) STRICT;
CREATE INDEX IF NOT EXISTS application_sessions_activity ON application_sessions(application_id, archived);
CREATE INDEX IF NOT EXISTS runs_session_created ON runs(session_id, created_at);
CREATE INDEX IF NOT EXISTS sessions_by_owner ON sessions(owner_id, created_at, id);
-- Keep personal inbox refresh independent of completed API traffic.
CREATE INDEX IF NOT EXISTS personal_run_sessions ON runs(owner_id,session_id) WHERE token_id IS NULL;
CREATE INDEX IF NOT EXISTS active_run_sessions ON runs(owner_id,session_id) WHERE status IN ('queued','running');
PRAGMA user_version = 4;
