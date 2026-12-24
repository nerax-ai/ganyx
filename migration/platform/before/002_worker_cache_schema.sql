-- Separate optional Worker cache database, not the platform database.
PRAGMA application_id = 1195459400;
PRAGMA user_version = 1;
CREATE TABLE action_cache_entries (
  namespace TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version TEXT NOT NULL,
  content BLOB NOT NULL CHECK(length(content) <= 2097152),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(namespace, owner_id, key, version)
) STRICT;
CREATE INDEX action_cache_owner ON action_cache_entries(owner_id, created_at);
