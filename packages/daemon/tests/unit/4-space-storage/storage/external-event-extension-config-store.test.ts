import { Database } from '../../../../src/storage/sqlite-compat';
import { beforeEach, describe, expect, test } from 'bun:test';
import type { ExternalEventExtensionConfigStore } from '../../../../src/lib/external-events/extension-config-store';
import { createExternalEventConfigStore } from '../../helpers/external-event-config-store';

let db: Database;
let store: ExternalEventExtensionConfigStore;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('CREATE TABLE spaces (id TEXT PRIMARY KEY)');
  store = createExternalEventConfigStore(db);
});

describe('ExternalEventExtensionConfigStore', () => {
  test('creates the configuration table', () => {
    const rows = db
      .prepare(
        `SELECT name FROM sqlite_master
				 WHERE type = 'table' AND name LIKE '%external_event%_configs'
				 ORDER BY name`
      )
      .all() as { name: string }[];

    expect(rows.map((row) => row.name)).toEqual(['external_event_extension_configs']);
  });

  test('returns disabled default global config when no row exists', async () => {
    await expect(store.getGlobalConfig('github')).resolves.toEqual({
      source: 'github',
      globallyEnabled: false,
      capabilities: {},
    });
  });

  test('persists and updates global config', async () => {
    await store.setGlobalConfig('github', {
      source: 'github',
      globallyEnabled: true,
      capabilities: { webhooks: true, polling: true, rpcConfig: true },
      secretsRef: 'secret/github',
      settings: { webhookPath: '/webhooks/github', pollIntervalMs: 60_000 },
    });

    await expect(store.getGlobalConfig('github')).resolves.toEqual({
      source: 'github',
      globallyEnabled: true,
      capabilities: { webhooks: true, polling: true, rpcConfig: true },
      secretsRef: 'secret/github',
      settings: { webhookPath: '/webhooks/github', pollIntervalMs: 60_000 },
    });

    await store.setGlobalConfig('github', {
      source: 'github',
      globallyEnabled: false,
      capabilities: { polling: true },
      settings: { pollIntervalMs: 120_000 },
    });

    await expect(store.getGlobalConfig('github')).resolves.toEqual({
      source: 'github',
      globallyEnabled: false,
      capabilities: { polling: true },
      settings: { pollIntervalMs: 120_000 },
    });
  });

  test('persists global config when optional settings are omitted', async () => {
    await store.setGlobalConfig('github', {
      source: 'github',
      globallyEnabled: true,
      capabilities: { webhooks: true },
    });

    await expect(store.getGlobalConfig('github')).resolves.toEqual({
      source: 'github',
      globallyEnabled: true,
      capabilities: { webhooks: true },
      settings: {},
    });
  });

  test('rejects a mismatched source identifier', async () => {
    await expect(
      store.setGlobalConfig('github', {
        source: 'slack',
        globallyEnabled: true,
        capabilities: {},
      })
    ).rejects.toThrow('must match');
  });

  test('rejects array capabilities to keep writes consistent with reads', async () => {
    await expect(
      store.setGlobalConfig('github', {
        source: 'github',
        globallyEnabled: true,
        capabilities: [] as unknown as { webhooks?: boolean },
      })
    ).rejects.toThrow('capabilities must be an object');
  });
});
