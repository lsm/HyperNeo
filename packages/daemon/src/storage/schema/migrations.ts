import type { Database as BunDatabase } from '../sqlite-compat.ts';
import baselineSchema from './baseline-v077.json' with { type: 'json' };
import { applyExtensionBaselines, extensionMigration, runExtensionRepairs } from './extensions.ts';
import { migrationAppliedAt, NEO_PLAN_SIGNOFF_ROLLOUT } from './migration-marker-time.ts';
import { BASELINE_MIGRATION } from './upgrade-floor.ts';
import { runMigration608 } from './m608-neo-proposal-done-when.ts';

export function runMigrations(db: BunDatabase, createBackup: () => void): void {
  ensureMigrationMarkersTable(db);
  seedHistoricalMigrationMarkers(db);
  applyExtensionBaselines(db, {
    applied: (key) => hasMigrationMarker(db, key),
    mark: (key) => markMigration(db, key),
  });

  let backupCreated = false;
  const ensureBackup = (): void => {
    if (backupCreated) return;
    createBackup();
    backupCreated = true;
  };
  const run = (key: string, migration: () => void): void => {
    runMarkedMigration(db, key, migration, ensureBackup);
  };
  const extensionStep = (key: string): void => {
    const migration = extensionMigration(key);
    if (migration) run(key, () => migration(db));
  };

  reconcileSdkMessageReplacementProjection(db);

  runExtensionRepairs(db);

  extensionStep('space_migration_566');
  run(migrationMarkerKey(608), () => runMigration608(db));
  run(NEO_PLAN_SIGNOFF_ROLLOUT, () => undefined);
}

function migrationMarkerKey(version: number): string {
  return `migration_${String(version).padStart(3, '0')}`;
}

function ensureMigrationMarkersTable(db: BunDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migration_markers (
      key TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);
}

function hasMigrationMarker(db: BunDatabase, key: string): boolean {
  return migrationAppliedAt(db, key) !== null;
}

function markMigration(db: BunDatabase, key: string): void {
  db.prepare(`INSERT OR IGNORE INTO migration_markers (key, applied_at) VALUES (?, ?)`).run(
    key,
    Date.now()
  );
}

function runMarkedMigration(
  db: BunDatabase,
  key: string,
  migration: () => void,
  ensureBackup: () => void
): void {
  if (hasMigrationMarker(db, key)) return;

  ensureBackup();
  migration();
  markMigration(db, key);
}

function seedHistoricalMigrationMarkers(db: BunDatabase): void {
  if (db.prepare('SELECT 1 FROM migration_markers LIMIT 1').get() || hasExistingDatabaseSchema(db))
    return;
  db.transaction(() => {
    for (const sql of baselineSchema) db.exec(sql);
    for (let version = 1; version <= BASELINE_MIGRATION; version++)
      markMigration(db, migrationMarkerKey(version));
    markMigration(db, 'migration_room_cleanup');
    const now = Date.now();
    db.prepare(
      `INSERT INTO external_event_extension_configs
       (source, globally_enabled, capabilities_json, secrets_ref, settings_json, created_at, updated_at)
       VALUES ('github', 1, '{"webhooks":true,"polling":false,"rpcConfig":true}', NULL, '{}', ?, ?)`
    ).run(now, now);
  })();
}

function hasExistingDatabaseSchema(db: BunDatabase): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name != 'migration_markers' LIMIT 1`
    )
    .get();
}

function tableExists(db: BunDatabase, tableName: string): boolean {
  const result = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
    .get(tableName);
  return !!result;
}

function tableHasColumn(db: BunDatabase, tableName: string, columnName: string): boolean {
  const result = db
    .prepare(`SELECT name FROM pragma_table_info('${tableName}') WHERE name = ?`)
    .get(columnName);
  return !!result;
}

export function configureMessageSearchFts(
  db: BunDatabase,
  options: { automerge?: 0 | 16 } = {}
): void {
  if (!tableExists(db, 'message_search_fts')) return;
  db.exec(
    `INSERT INTO message_search_fts(message_search_fts, rank) VALUES('automerge', ${options.automerge ?? 0})`
  );
  db.exec(`INSERT INTO message_search_fts(message_search_fts, rank) VALUES('crisismerge', 16)`);
}

export function reconcileSdkMessageReplacementProjection(db: BunDatabase): void {
  if (
    !tableExists(db, 'sdk_messages') ||
    !tableExists(db, 'sdk_message_replacements') ||
    !tableHasColumn(db, 'sdk_messages', 'sdk_uuid') ||
    !tableHasColumn(db, 'sdk_messages', 'replacement_metadata_normalized')
  ) {
    return;
  }

  db.exec(`
    UPDATE sdk_messages
       SET sdk_uuid = CASE
         WHEN json_valid(sdk_message)
          AND json_type(sdk_message, '$.uuid') = 'text'
          AND json_extract(sdk_message, '$.uuid') != ''
         THEN json_extract(sdk_message, '$.uuid')
         ELSE NULL
       END
     WHERE replacement_metadata_normalized = 0
  `);

  db.exec(`
    INSERT OR IGNORE INTO sdk_message_replacements (
      source_message_id, session_id, task_id, target_uuid, kind
    )
    SELECT sm.id, sm.session_id, sm.task_id, superseded.value, 'superseded'
      FROM sdk_messages sm
      JOIN json_each(
        CASE WHEN json_valid(sm.sdk_message) THEN sm.sdk_message ELSE '{}' END,
        '$.supersedes'
     ) superseded
     WHERE sm.replacement_metadata_normalized = 0
       AND json_type(
         CASE WHEN json_valid(sm.sdk_message) THEN sm.sdk_message ELSE '{}' END,
         '$.supersedes'
       ) = 'array'
       AND typeof(superseded.value) = 'text'
       AND superseded.value != ''
  `);
  db.exec(`
    INSERT OR IGNORE INTO sdk_message_replacements (
      source_message_id, session_id, task_id, target_uuid, kind
    )
    SELECT sm.id, sm.session_id, sm.task_id, retracted.value, 'retracted'
      FROM sdk_messages sm
      JOIN json_each(
        CASE WHEN json_valid(sm.sdk_message) THEN sm.sdk_message ELSE '{}' END,
        '$.retracted_message_uuids'
     ) retracted
     WHERE sm.replacement_metadata_normalized = 0
       AND sm.message_subtype = 'model_refusal_fallback'
       AND json_type(
         CASE WHEN json_valid(sm.sdk_message) THEN sm.sdk_message ELSE '{}' END,
         '$.retracted_message_uuids'
       ) = 'array'
       AND typeof(retracted.value) = 'text'
       AND retracted.value != ''
  `);

  db.exec(`
    UPDATE sdk_messages
       SET replacement_metadata_normalized = 1
     WHERE replacement_metadata_normalized = 0
  `);
}
