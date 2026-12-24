import { ExternalEventExtensionConfigStore } from '../../../src/lib/external-events/extension-config-store.ts';
import type { Database as BunDatabase } from '../../../src/storage/sqlite-compat.ts';

export function createExternalEventConfigStore(db: BunDatabase): ExternalEventExtensionConfigStore {
  db.exec(`
		CREATE TABLE IF NOT EXISTS external_event_extension_configs (
			source TEXT PRIMARY KEY,
			globally_enabled INTEGER NOT NULL DEFAULT 0,
			capabilities_json TEXT NOT NULL,
			secrets_ref TEXT,
			settings_json TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);
  return new ExternalEventExtensionConfigStore(db);
}
