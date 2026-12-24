import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Provider } from '@hyperneo/shared/provider';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import {
  codingStartAlternatives,
  rankCodingTargets,
} from '../../../../src/lib/neo/packs/coding/stage-lines.ts';
import { neoEnabledPacks } from '../../../../src/lib/neo/packs/index.ts';
import { createModelRoutingPack } from '../../../../src/lib/neo/packs/model-routing/pack.ts';
import { catalogModel, driverCodingLines } from '../../helpers/coding-lines.ts';
import { judgeMedium } from '../../helpers/model-judge.ts';

test('model routing is on by default and an explicit pack list still wins', () => {
  expect(neoEnabledPacks()).toContain('model-routing');
  expect(neoEnabledPacks({ packs: ['coding'] })).toEqual(['coding']);
});

describe('a coding start with no routes or rules saved', () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
  });

  afterEach(() => db.close());

  const never = () => new Promise<never>(() => {});
  const used = (percent: number) => async () => ({
    supported: true,
    provider: 'x',
    windows: [{ label: '5 hours', used: percent, limit: 100, resetAt: null }],
  });
  const ready = async () => true;
  const catalog = [catalogModel('opus', 'anthropic'), catalogModel('other', 'kimi')];

  const start = async (anthropic: object, kimi: object) => {
    let reads = 0;
    const providers: Record<string, object> = { anthropic, kimi };
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: (id) => {
        reads += 1;
        return providers[id] as Provider;
      },
    });
    const lines = {
      ...driverCodingLines(catalog),
      rank: async (...args: Parameters<NonNullable<typeof pack.rankLines>>) =>
        pack.rankLines!(...args),
    };
    const named = { adapter: 'hyperneo', model: 'opus' };
    const result = await rankCodingTargets(
      lines,
      'coding.write',
      await codingStartAlternatives(named, lines),
      {}
    );
    return { model: 'reason' in result ? result.reason : result.value[0].model, reads };
  };

  test.each<[string, object, object]>([
    [
      'the named model’s plan is at 100 percent',
      { isAvailable: ready, getUsage: used(100) },
      { isAvailable: ready, getUsage: used(5) },
    ],
    [
      'the usage read hangs',
      { isAvailable: ready, getUsage: never },
      { isAvailable: ready, getUsage: used(5) },
    ],
    ['the sign-in check hangs', { isAvailable: never }, { isAvailable: never }],
  ])('starts on the named model without reading anything when %s', async (_, a, b) => {
    expect(await start(a, b)).toEqual({ model: 'opus', reads: 0 });
  });

  test('still moves off an exhausted model once a route is saved', async () => {
    db.prepare(
      `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       VALUES ('model-routing', 'global', '', 'routes', ?, 'human', 1)`
    ).run(
      JSON.stringify([{ kind: 'coding.write', lines: [{ provider: 'anthropic', model: 'opus' }] }])
    );
    expect(
      (await start({ isAvailable: ready, getUsage: used(100) }, { isAvailable: ready })).model
    ).toBe('other');
  });
});
