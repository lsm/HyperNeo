import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Provider } from '@hyperneo/shared/provider';
import { saveNeoPackPreference } from '../../../../src/lib/neo/preferences.ts';
import { createModelRoutingPack } from '../../../../src/lib/neo/packs/model-routing/pack.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';

const target = { verb: 'start' as const, adapter: 'codex-desktop', provider: 'openai' };
const draft = { title: 'Fix it', instruction: 'Fix it.', named: { workKind: 'operate' } };
const provider = {
  isAvailable: async () => true,
  getAuthStatus: async () => ({ isAuthenticated: true }),
} as unknown as Provider;

describe('rankStart for an adapter-only Codex start', () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
  });
  afterEach(() => db.close());

  const pack = (startModels: () => Promise<never[]> | undefined, check = async () => true) =>
    createModelRoutingPack({
      database: () => db,
      provider: () => provider,
      models: () => [],
      readDeadlineMs: 10,
      startModels,
      workAdapters: async () => ({
        ok: true,
        value: [
          {
            id: 'codex-desktop',
            capabilities: ['start'],
            identity: { fixedProvider: 'openai', configurable: true },
          },
        ],
      }),
      check,
      judge: async () => ({ line: 1, reason: 'only line', usage: { input: 1, output: 1 } }),
    });

  test('an unreadable catalog says so instead of "no matching models"', async () => {
    const selected = await pack(() => new Promise<never[]>(() => {})).rankStart!({
      draft,
      target,
      scope: {},
    });
    expect(selected).toEqual({ reason: expect.stringContaining('could not be read') });
  });

  test('an unreadable catalog still starts on a saved Codex tier line', async () => {
    saveNeoPackPreference(
      db,
      'model-routing',
      { kind: 'global', key: '' },
      'modelTiers',
      [{ provider: 'openai', model: 'gpt-6.2-sol', tier: 'default' }],
      Date.now()
    );
    const selected = await pack(() => new Promise<never[]>(() => {})).rankStart!({
      draft,
      target,
      scope: {},
    });
    expect(selected).toMatchObject({ provider: 'openai', model: 'gpt-6.2-sol' });
  });

  test('a readable empty catalog keeps the plain refusal', async () => {
    const selected = await pack(() => Promise.resolve([])).rankStart!({
      draft,
      target,
      scope: {},
    });
    expect(selected).toEqual({ reason: expect.stringContaining('no matching models') });
  });
});
