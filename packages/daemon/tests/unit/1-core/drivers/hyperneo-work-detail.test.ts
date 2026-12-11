import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createHyperneoAdapter,
  type HyperneoAdapterDeps,
} from '../../../../src/lib/drivers/hyperneo-adapter.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database as RawDatabase } from '../../../../src/storage/sqlite-compat.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';

const ref = { adapter: 'hyperneo', id: 'worker' };
let db: Awaited<ReturnType<typeof createTestDb>>;
let stored: RawDatabase;

beforeEach(async () => {
  db = await createTestDb();
  await db.createSession({
    ...createTestSession(ref.id),
    title: 'Synthetic worker',
    type: 'worker',
  });
  stored = new RawDatabase(':memory:');
  runMigrations(stored, () => {});
  createTables(stored);
  stored.exec('PRAGMA foreign_keys=OFF');
  bindGateway(db.getDatabase(), new DbGateway(':memory:', stored));
});

afterEach(async () => {
  stored.close();
  await db.close();
});

const deps: HyperneoAdapterDeps = {
  readTurnFacts: async () => [],
  readTurnEnds: async () => [],
  db: () => db.getDatabase(),
  machine: 'synthetic',
  searchChats: async () => [],
  handoff: async () => ({ kind: 'enqueued', id: 'unused' }),
  sessions: {
    create: async () => {
      throw new Error('unused');
    },
    resolveModel: async () => null,
    model: () => null,
    chooseWorktree: async () => {},
    announce: () => {},
    interrupt: () => false,
    dropRestartResume: async () => false,
  },
  neoFolder: () => '/synthetic/neo',
  folderExists: () => true,
  makeFolder: () => {},
  homeDir: '/synthetic',
};

describe('createHyperneoAdapter', () => {
  test('status reads a worker chat off the calling connection', async () => {
    const messages = new SDKMessageRepository(stored);
    const since = Date.now() - 60_000;
    messages.saveUserMessage(ref.id, {
      type: 'user',
      uuid: 'prompt',
      session_id: ref.id,
      parent_tool_use_id: null,
      inputKind: 'human',
      message: { role: 'user', content: 'Build the synthetic part' },
    } as never);
    messages.saveSDKMessage(ref.id, {
      type: 'result',
      subtype: 'success',
      uuid: 'result',
      session_id: ref.id,
      result: 'The synthetic part is built',
      is_error: false,
      parent_tool_use_id: null,
    } as never);
    const driver = createHyperneoAdapter(deps);
    const result = await driver.status!(ref, since);
    expect(result).toMatchObject({
      ok: true,
      value: {
        lastReply: 'The synthetic part is built',
        humanInputSince: true,
        recentInputs: [expect.objectContaining({ text: 'Build the synthetic part' })],
        exchange: [
          expect.objectContaining({ role: 'user', text: 'Build the synthetic part' }),
          expect.objectContaining({ role: 'agent', text: 'The synthetic part is built' }),
        ],
      },
    });
    const plain = await driver.status!(ref);
    expect(plain).toMatchObject({
      ok: true,
      value: { lastReply: 'The synthetic part is built' },
    });
    expect(plain).not.toHaveProperty('value.exchange');
    expect(plain).not.toHaveProperty('value.humanInputSince');
  });
});
