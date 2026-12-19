import { afterEach, expect, test } from 'bun:test';
import type { Query, SDKControlGetContextUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { ModelInfo, Session } from '@hyperneo/shared';
import { ContextFetcher } from '../../../../src/lib/agent/context-fetcher';
import {
  getSessionContextModelInfo,
  getModelInfo,
  setModelsCache,
} from '../../../../src/lib/model-service';
import { neoCompactionView } from '../../../../src/lib/neo/session-policy';
import type { Database } from '../../../../src/storage/database';
import { createNeoTables } from '../../../../src/storage/schema/neo';
import { Database as SQLite } from '../../../../src/storage/sqlite-compat';

const model = {
  id: 'fixture-selected',
  name: 'Fixture',
  provider: 'deepseek',
  contextWindow: 1_000_000,
  autoCompactPercent: 80,
  available: true,
} as ModelInfo;
afterEach(() => setModelsCache(new Map()));

test.each(['deepseek', 'anthropic'] as const)(
  'applies the same session setting through %s response-model resolution',
  async (provider) => {
    const selected = { ...model, provider };
    const responseModel = { ...selected, id: 'fixture-response', autoCompactPercent: 90 };
    setModelsCache(new Map([['global', [selected, responseModel]]]));
    const session = {
      id: 'neo:fixture',
      config: { model: selected.id, provider, autoCompactPercent: 70 },
      metadata: {},
    } as Session;
    const metadata = await getSessionContextModelInfo(session);
    const response = {
      model: responseModel.id,
      totalTokens: 690_000,
      maxTokens: 1_000_000,
      rawMaxTokens: 1_000_000,
      percentage: 69,
      categories: [],
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      gridRows: [],
      apiUsage: null,
      isAutoCompactEnabled: true,
      autoCompactThreshold: 900_000,
    } as SDKControlGetContextUsageResponse;
    const query = { getContextUsage: async () => response } as unknown as Query;
    const info = await new ContextFetcher(session.id).fetch(query, metadata);
    expect(info?.autoCompactPercent).toBe(70);
    expect(info?.autoCompactThreshold).toBe(700_000);
    expect((await getModelInfo(selected.id, 'global', provider))?.autoCompactPercent).toBe(80);
    expect(
      (await getSessionContextModelInfo({ ...session, id: 'ordinary' }))?.autoCompactPercent
    ).toBe(70);
  }
);

test.each([
  [300_000, 30],
  [900_000, 90],
  [2_000_000, 200],
])(
  'a session window of %d replaces the default and session percentages',
  async (window, percent) => {
    setModelsCache(new Map([['global', [model]]]));
    const info = await getSessionContextModelInfo({
      id: 'ordinary',
      config: {
        model: model.id,
        provider: 'deepseek',
        autoCompactPercent: 70,
        autoCompactWindow: window,
      },
      metadata: {},
    } as Session);
    expect(info?.autoCompactPercent).toBe(percent);
    expect(info?.autoCompactPercentOverride).toBeUndefined();
  }
);

test('a saved Neo percentage leaves the turn-end threshold to the hard limit', async () => {
  const native = { ...model, provider: 'anthropic' } as ModelInfo;
  setModelsCache(new Map([['global', [native]]]));
  const sqlite = new SQLite(':memory:');
  try {
    createNeoTables(sqlite);
    sqlite
      .prepare('INSERT INTO neo_session_bindings (session_id,concern_id,kind) VALUES (?,NULL,?)')
      .run('neo:fixture', 'neo');
    const db = { getDatabase: () => sqlite } as unknown as Database;
    const response = {
      model: native.id,
      totalTokens: 290_000,
      maxTokens: 1_000_000,
      rawMaxTokens: 1_000_000,
      percentage: 29,
      categories: [],
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      gridRows: [],
      apiUsage: null,
      isAutoCompactEnabled: true,
      autoCompactThreshold: 300_000,
    } as SDKControlGetContextUsageResponse;
    const query = { getContextUsage: async () => response } as unknown as Query;
    const threshold = async (id: string) => {
      const session = {
        id,
        config: { model: native.id, provider: 'anthropic', autoCompactPercent: 10 },
        metadata: {},
      } as Session;
      const info = await getSessionContextModelInfo(neoCompactionView(db, session));
      return (await new ContextFetcher(id).fetch(query, info))?.autoCompactThreshold;
    };
    expect(await threshold('neo:fixture')).toBe(300_000);
    expect(await threshold('ordinary')).toBe(100_000);
  } finally {
    sqlite.close();
  }
});
