import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';

const schema = readFileSync(new URL('../../../migration/platform/before/001_platform_schema.sql', import.meta.url), 'utf8');
const environmentSchema = readFileSync(new URL('../../../migration/platform/before/003_environment_schema.sql', import.meta.url), 'utf8');

const applicationSchema = readFileSync(new URL('../../../migration/applications/before/001_applications.sql', import.meta.url), 'utf8');
const accountingSchema = readFileSync(new URL('../../../migration/accounting/before/001_run_accounting.sql', import.meta.url), 'utf8');
const accountingBackfill = readFileSync(new URL('../../../migration/accounting/before/002_backfill_run_totals.sql', import.meta.url), 'utf8');

const administrationSchema = readFileSync(new URL('../../../migration/administration/before/001_platform_management.sql', import.meta.url), 'utf8');

export function openDatabase(path = ':memory:', beforeMigration?: (db: Database.Database) => void): Database.Database {
  const db = new Database(path);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    db.transaction(() => {
      const version = db.pragma('user_version', { simple: true });
      if (version === 0) db.exec(schema);
      else if (version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5) throw new Error('unsupported_database_version');
      // Validate the supported v1 baseline before applying any additive migration.
      // Foundation-only development databases must not be partially upgraded.
      db.prepare('SELECT id, archived FROM agents LIMIT 0').all();
      db.prepare('SELECT id, archived FROM instances LIMIT 0').all();
      db.prepare('SELECT id, resource_bindings, extension_configurations, failure_notification FROM instances LIMIT 0').all();
      db.prepare('SELECT snapshot, bytes FROM run_artifact_stores LIMIT 0').all();
      for (const table of ['resources', 'resource_revisions', 'resource_grants', 'tool_connections', 'channels', 'channel_pairings', 'channel_bindings', 'channel_deliveries', 'channel_replies', 'worker_jobs']) db.prepare(`SELECT * FROM ${table} LIMIT 0`).all();
      db.prepare('SELECT adapter, slack_envelope, gitea_configuration FROM channels LIMIT 0').all();
      beforeMigration?.(db);
      if (version === 0 || version === 1) db.exec(environmentSchema);
      if (db.pragma('user_version', { simple: true }) === 2) {
        db.exec(accountingSchema);
        db.exec(accountingBackfill);
      }
      if (db.pragma('user_version', { simple: true }) === 3) db.exec(applicationSchema);
      if (db.pragma('user_version', { simple: true }) === 4) db.exec(administrationSchema);
      db.prepare('SELECT application_id FROM application_tokens LIMIT 0').all();
      db.prepare('SELECT application_id, archived FROM application_sessions LIMIT 0').all();
      db.prepare('DELETE FROM deleted_run_keys WHERE expires_at <= ?').run(Date.now());
    }).immediate();
    return db;
  } catch (error) { db.close(); throw error; }
}
