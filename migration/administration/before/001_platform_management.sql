ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin','user'));
ALTER TABLE users ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1));
ALTER TABLE applications ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1));
CREATE TABLE administration_audit (
  id INTEGER PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE platform_model_grants (
  group_ref TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY(group_ref,user_id)
) STRICT;
CREATE TABLE platform_model_bindings (
  id TEXT NOT NULL PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  group_ref TEXT NOT NULL
) STRICT;
PRAGMA user_version = 5;
