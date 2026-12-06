import { describe, expect, test } from 'bun:test';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('saved thinking on database upgrade', () => {
  test('converts settings levels and keeps inheritance on the next startup', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      db.exec("DELETE FROM migration_markers WHERE key = 'migration_566'");
      const model = { provider: 'anthropic', model: 'sonnet' };
      const saved = {
        thinkingLevel: ' THINK32K ',
        fallbackModels: [
          { ...model, thinkingLevel: 'think8k' },
          { ...model },
          { ...model, thinkingLevel: null },
        ],
        desktopControlModels: [{ ...model, thinkingLevel: 'auto' }],
        modelFallbackMap: { sonnet: [{ ...model, thinkingLevel: 'extra  high' }] },
        neo: {
          preferences: {
            ...model,
            thinkingLevel: 'think64k',
            fallbacks: [{ ...model, thinkingLevel: 'unknown' }],
          },
          front: {
            enabled: false,
            model: {
              ...model,
              thinkingLevel: 'think24k',
              fallbacks: [{ ...model, thinkingLevel: 'think48k' }],
            },
          },
        },
      };
      db.prepare('UPDATE global_settings SET settings = ?').run(JSON.stringify(saved));
      const readSettings = () =>
        JSON.parse(
          db.query<{ settings: string }, []>('SELECT settings FROM global_settings').get()!.settings
        );
      runMigrations(db, () => {});
      expect(readSettings()).toEqual({
        thinkingLevel: 'xhigh',
        fallbackModels: [
          { ...model, thinkingLevel: 'low' },
          model,
          { ...model, thinkingLevel: null },
        ],
        desktopControlModels: [{ ...model, thinkingLevel: 'off' }],
        modelFallbackMap: { sonnet: [{ ...model, thinkingLevel: 'xhigh' }] },
        neo: {
          preferences: {
            ...model,
            thinkingLevel: 'ultra',
            fallbacks: [{ ...model, thinkingLevel: 'off' }],
          },
          front: {
            enabled: false,
            model: {
              ...model,
              thinkingLevel: 'high',
              fallbacks: [{ ...model, thinkingLevel: 'max' }],
            },
          },
        },
      });
      runMigrations(db, () => {
        throw new Error('Migration ran twice');
      });
    } finally {
      db.close();
    }
  });
});
