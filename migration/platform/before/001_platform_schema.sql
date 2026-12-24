-- SQLite: new Ganyx database baseline. This package has not been deployed.
CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE spaces (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE
) STRICT;

CREATE TABLE auth_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at);

CREATE TABLE platform_metadata (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  agent_ids TEXT NOT NULL CHECK(json_valid(agent_ids)),
  scopes TEXT NOT NULL CHECK(json_valid(scopes)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0, 1))
) STRICT;
CREATE INDEX api_tokens_owner ON api_tokens(owner_id, created_at);

CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  definition TEXT NOT NULL CHECK(json_valid(definition)),
  visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private', 'public')),
  published_revision INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_id, name)
) STRICT;

CREATE TABLE agent_revisions (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  revision INTEGER NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(agent_id, revision)
) STRICT;

CREATE TABLE agent_grants (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  actions TEXT NOT NULL CHECK(json_valid(actions)),
  PRIMARY KEY(agent_id, user_id)
) STRICT;

CREATE TABLE connections (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  protocol TEXT NOT NULL CHECK(protocol IN ('openai-chat', 'openai-responses', 'anthropic')),
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  capabilities TEXT NOT NULL CHECK(json_valid(capabilities)),
  credential_revision INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_id, name),
  UNIQUE(id, owner_id)
) STRICT;

CREATE TABLE connection_credentials (
  connection_id TEXT NOT NULL REFERENCES connections(id),
  revision INTEGER NOT NULL,
  envelope TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0, 1)),
  PRIMARY KEY(connection_id, revision)
) STRICT;

CREATE TABLE instances (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  name TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  resource_bindings TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(resource_bindings)),
  extension_configurations TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(extension_configurations)),
  failure_notification TEXT CHECK(failure_notification IS NULL OR json_valid(failure_notification)),
  revision INTEGER NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
  created_at INTEGER NOT NULL,
  FOREIGN KEY(connection_id, owner_id) REFERENCES connections(id, owner_id),
  FOREIGN KEY(agent_id, revision) REFERENCES agent_revisions(agent_id, revision),
  UNIQUE(owner_id, agent_id, name)
) STRICT;
CREATE UNIQUE INDEX instances_default ON instances(owner_id, agent_id) WHERE is_default = 1;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  instance_id TEXT NOT NULL REFERENCES instances(id),
  messages TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(messages)),
  interrupted INTEGER NOT NULL DEFAULT 0 CHECK(interrupted IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  instance_id TEXT NOT NULL REFERENCES instances(id),
  session_id TEXT NOT NULL REFERENCES sessions(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  connection_id TEXT NOT NULL REFERENCES connections(id),
  credential_revision INTEGER NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted')),
  request_hash TEXT NOT NULL,
  idempotency_key TEXT,
  budget_day TEXT NOT NULL,
  reserved_tokens INTEGER NOT NULL,
  token_id TEXT REFERENCES api_tokens(id),
  created_at INTEGER NOT NULL,
  UNIQUE(owner_id, idempotency_key)
) STRICT;
CREATE INDEX runs_owner ON runs(owner_id, created_at);
CREATE INDEX runs_notification_status ON runs(json_extract(snapshot, '$.failureNotification.status'), owner_id, created_at);
CREATE UNIQUE INDEX runs_active_session ON runs(session_id) WHERE status IN ('queued', 'running');

CREATE TABLE run_artifact_stores (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 0 AND 8388608)
) STRICT;

CREATE TABLE run_events (
  run_id TEXT NOT NULL REFERENCES runs(id),
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)),
  timestamp INTEGER NOT NULL,
  PRIMARY KEY(run_id, sequence)
) STRICT;

CREATE TABLE usage_budgets (
  owner_id TEXT NOT NULL REFERENCES users(id),
  day TEXT NOT NULL,
  reserved INTEGER NOT NULL DEFAULT 0,
  consumed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(owner_id, day)
) STRICT;

CREATE TABLE resources (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  spec TEXT NOT NULL CHECK(json_valid(spec)),
  visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private', 'public')),
  published_revision INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_id, name)
) STRICT;
CREATE TABLE resource_revisions (
  resource_id TEXT NOT NULL REFERENCES resources(id),
  revision INTEGER NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0, 1)),
  PRIMARY KEY(resource_id, revision)
) STRICT;
CREATE TABLE resource_grants (
  resource_id TEXT NOT NULL REFERENCES resources(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY(resource_id, user_id)
) STRICT;
CREATE TABLE tool_connections (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  envelope TEXT NOT NULL,
  revision INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_id, name)
) STRICT;

CREATE TABLE channels (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  secret_envelope TEXT NOT NULL,
  adapter TEXT NOT NULL DEFAULT 'generic' CHECK(adapter IN ('generic', 'slack', 'gitea')),
  slack_envelope TEXT,
  gitea_configuration TEXT CHECK(gitea_configuration IS NULL OR json_valid(gitea_configuration)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  UNIQUE(owner_id, name),
  CHECK((adapter = 'slack' AND slack_envelope IS NOT NULL AND gitea_configuration IS NULL)
    OR (adapter = 'gitea' AND slack_envelope IS NULL AND gitea_configuration IS NOT NULL)
    OR (adapter = 'generic' AND slack_envelope IS NULL AND gitea_configuration IS NULL))
) STRICT;
CREATE TABLE channel_pairings (
  code_hash TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  instance_id TEXT NOT NULL REFERENCES instances(id),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX channel_pairings_owner ON channel_pairings(owner_id, expires_at);
CREATE TABLE channel_bindings (
  id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  instance_id TEXT NOT NULL REFERENCES instances(id),
  actor TEXT NOT NULL,
  conversation TEXT NOT NULL,
  token_id TEXT NOT NULL REFERENCES api_tokens(id),
  token_envelope TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX channel_bindings_identity ON channel_bindings(channel_id, actor, conversation) WHERE revoked = 0;
CREATE INDEX channel_bindings_owner ON channel_bindings(owner_id, created_at);
CREATE TABLE channel_deliveries (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  event_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  binding_id TEXT REFERENCES channel_bindings(id),
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
  error_code TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(channel_id, event_id)
) STRICT;
CREATE TABLE channel_replies (
  channel_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  target_channel TEXT NOT NULL,
  target_thread TEXT,
  credential_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'uncertain')),
  error_code TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(channel_id, event_id),
  FOREIGN KEY(channel_id, event_id) REFERENCES channel_deliveries(channel_id, event_id)
) STRICT;
CREATE INDEX channel_replies_pending ON channel_replies(status, created_at);

CREATE TABLE worker_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  call_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued', 'leased', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'uncertain')),
  worker_id TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  lease_hash TEXT,
  expires_at INTEGER,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(run_id, call_id)
) STRICT;
CREATE INDEX worker_jobs_pending ON worker_jobs(status, created_at);
CREATE INDEX worker_jobs_capacity ON worker_jobs(worker_id, status);

PRAGMA user_version = 1;
