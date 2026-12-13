import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAEMON_CONFIG_KEY_CATALOG } from '@hyperneo/shared';
import { createDaemonApp } from '../../../../src/app';
import type { Config } from '../../../../src/config';

if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
  (globalThis as { Bun?: unknown }).Bun = {
    serve: () => ({ stop() {} }),
  };
}

describe('Daemon App daemon-config bootstrap', () => {
  let config: Config;
  let originalTestUserSettingsDir: string | undefined;
  let bunServeSpy: ReturnType<typeof spyOn> | null = null;
  const savedCatalogEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const entry of DAEMON_CONFIG_KEY_CATALOG) {
      savedCatalogEnv.set(entry.legacyEnvName, process.env[entry.legacyEnvName]);
      delete process.env[entry.legacyEnvName];
    }
    originalTestUserSettingsDir = process.env.TEST_USER_SETTINGS_DIR;
    process.env.TEST_USER_SETTINGS_DIR = join(tmpdir(), `hyperneo-test-settings-${Date.now()}`);
    bunServeSpy = spyOn(Bun, 'serve').mockImplementation(
      (_opts: Parameters<typeof Bun.serve>[0]) =>
        ({
          stop() {},
        }) as never
    );
    config = {
      host: 'localhost',
      port: 0,
      defaultModel: 'claude-sonnet-4-5-20250929',
      maxTokens: 8192,
      temperature: 1.0,
      dbPath: ':memory:',
      maxSessions: 10,
      maxSubscriptionsPerClient: 128,
      nodeEnv: 'test',
      disableWorktrees: true,
      structuredLogMaxBytes: 10 * 1024 * 1024,
      structuredLogRetainedFiles: 5,
      structuredLogMaxPendingBytes: 2 * 1024 * 1024,
    };
  });

  afterEach(() => {
    for (const [name, value] of savedCatalogEnv) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    savedCatalogEnv.clear();
    if (originalTestUserSettingsDir !== undefined) {
      process.env.TEST_USER_SETTINGS_DIR = originalTestUserSettingsDir;
    } else {
      delete process.env.TEST_USER_SETTINGS_DIR;
    }
    if (bunServeSpy) {
      bunServeSpy.mockRestore();
      bunServeSpy = null;
    }
  });

  test('leaves the legacy table empty and preserves existing data on restart', {
    timeout: 40_000,
  }, async () => {
    const tmpDir = join(
      tmpdir(),
      `hyperneo-dc04-bootstrap-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(tmpDir, { recursive: true });
    const dbPath = join(tmpDir, 'daemon.db');
    try {
      process.env.HYPERNEO_MESSAGE_DELIVERY_MAX_CONCURRENT = '7';
      const firstBoot = await createDaemonApp({
        config: { ...config, dbPath },
        verbose: false,
        standalone: false,
      });
      const stored = '{ "deliveryPolicy": { "messageDeliveryMaxConcurrent": 3 }, "unknown": true }';
      try {
        const db = firstBoot.db.getDatabase();
        expect(db.prepare('SELECT * FROM daemon_config').all()).toEqual([]);
        db.prepare('INSERT INTO daemon_config (id, config_json, updated_at) VALUES (1, ?, 42)').run(
          stored
        );
      } finally {
        await firstBoot.cleanup();
      }

      process.env.HYPERNEO_MESSAGE_DELIVERY_MAX_CONCURRENT = '11';
      const secondBoot = await createDaemonApp({
        config: { ...config, dbPath },
        verbose: false,
        standalone: false,
      });
      try {
        expect(secondBoot.db.getDatabase().prepare('SELECT * FROM daemon_config').all()).toEqual([
          { id: 1, config_json: stored, updated_at: 42 },
        ]);
      } finally {
        await secondBoot.cleanup();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
