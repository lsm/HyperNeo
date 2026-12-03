import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHyperneoAdapter } from '../../../../src/lib/drivers/hyperneo-adapter.ts';
import { frontSessionId } from '../../../../src/lib/neo/front-mode.ts';
import type { WorkAdapter } from '../../../../src/lib/drivers/types.ts';
import type { UsageCall, UsageSourceId } from '../../../../src/lib/usage/calls.ts';
import { callKey } from '../../../../src/lib/usage/calls.ts';
import { queryUsage } from '../../../../src/lib/usage/query.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { writeUsageChunk } from '../../../../src/storage/repositories/usage-ledger-worker.ts';
import { runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

let db: Database;

const call = (sessionId: string, at: string, output: number): UsageCall => ({
  sessionId,
  ref: { messageId: `${sessionId}-${at}`, requestId: null },
  at,
  model: 'm',
  uncachedInput: 10,
  cacheWrite: null,
  cacheRead: null,
  output,
  reasoning: null,
  contextTokens: 100,
});

async function seed(source: UsageSourceId, calls: UsageCall[]) {
  await gatewayFor(db).run(writeUsageChunk, {
    source,
    path: `/${source}.jsonl`,
    offset: 1,
    state: {},
    calls: calls.map((c) => ({ ...c, key: callKey(source, c) })),
    compactions: [],
  });
}

function session(id: string, sdkSessionId: string, pastSdkSessionIds: string[] = []) {
  db.prepare(
    `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata, sdk_session_id)
     VALUES (?, ?, '2026-12-01', '2026-12-01', 'active', '{}', ?, ?)`
  ).run(id, id, JSON.stringify({ pastSdkSessionIds }), sdkSessionId);
}

function started(adapter: string, id: string, todoId: string | null, at = 0) {
  db.prepare(
    'INSERT INTO work_started_sessions (adapter, id, started_at, todo_id) VALUES (?, ?, ?, ?)'
  ).run(adapter, id, at, todoId);
}

const desktop: WorkAdapter = {
  id: 'claude-desktop',
  capabilities: [],
  find: () => [],
  usageSource: {
    source: 'claude',
    sessionIds: async (ids) => new Map(ids.map((id) => [id, [`cli-${id}`]])),
  },
};
const codex: WorkAdapter = {
  id: 'codex-desktop',
  capabilities: [],
  find: () => [],
  usageSource: { source: 'codex' },
};
const copilot: WorkAdapter = {
  id: 'copilot-cli',
  capabilities: [],
  find: () => [],
};

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, () => {});
});

afterEach(() => db.close());

describe('usage.query', () => {
  test('attributes each session once by joining work and session records', async () => {
    const hour = '2026-12-01T10';
    await seed('claude', [
      call('sdk-worker', `${hour}:01:00.000Z`, 1),
      call('cli-local_1', `${hour}:02:00.000Z`, 2),
      call('sdk-neo', `${hour}:03:00.000Z`, 4),
      call('mine', `${hour}:04:00.000Z`, 8),
      call('mine', '2026-11-30T10:00:00.000Z', 1000),
    ]);
    await seed('codex', [call('rollout-1', `${hour}:05:00.000Z`, 16)]);
    session('hn-1', 'sdk-worker');
    session('neo:abc', 'sdk-neo');
    started('hyperneo', 'hn-1', 'todo-a');
    started('claude-desktop', 'local_1', 'todo-b');
    started('codex-desktop', 'rollout-1', null);
    const hyperneo = createHyperneoAdapter({ db: () => db, sessions: {} } as never);

    const result = await queryUsage(db, [hyperneo, desktop, codex, copilot], {
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      bucket: 'day',
      groupBy: 'attribution',
    });

    expect(
      Object.fromEntries(result.rows.map((row) => [row.group, [row.calls, row.output]]))
    ).toEqual({
      human: [1, 8],
      neo: [1, 4],
      'todo:todo-a': [1, 1],
      'todo:todo-b': [1, 2],
      'worker:codex-desktop': [1, 16],
    });
    expect(result.unavailable).toEqual(['copilot-cli']);
  });

  test("calls under a HyperNeo session's retired transcript ids keep its attribution", async () => {
    await seed('claude', [
      call('sdk-old', '2026-12-01T10:00:00.000Z', 1),
      call('sdk-new', '2026-12-01T11:00:00.000Z', 2),
      call('sdk-neo-old', '2026-12-01T12:00:00.000Z', 4),
    ]);
    session('hn-1', 'sdk-new', ['sdk-old']);
    session('neo:conv-1', 'sdk-neo', ['sdk-neo-old']);
    started('hyperneo', 'hn-1', 'todo-a');
    const hyperneo = createHyperneoAdapter({ db: () => db, sessions: {} } as never);

    const result = await queryUsage(db, [hyperneo], {
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      bucket: 'day',
      groupBy: 'attribution',
    });

    expect(Object.fromEntries(result.rows.map((row) => [row.group, row.output]))).toEqual({
      neo: 4,
      'todo:todo-a': 3,
    });
  });

  test("Neo's front session counts as neo even when synced as HyperNeo work", async () => {
    const front = frontSessionId('conv-1');
    await seed('claude', [call('sdk-front', '2026-12-01T10:00:00.000Z', 1)]);
    session('neo:conv-1', 'sdk-neo');
    session(front, 'sdk-front');
    started('hyperneo', front, null);
    const hyperneo = createHyperneoAdapter({ db: () => db, sessions: {} } as never);

    const result = await queryUsage(db, [hyperneo], {
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      bucket: 'day',
      groupBy: 'attribution',
    });

    expect(result.rows.map((row) => row.group)).toEqual(['neo']);
  });

  test('a reused worker credits each call to the todo holding it then, else the latest claim', async () => {
    db.exec('PRAGMA foreign_keys = OFF');
    await seed('codex', [
      call('rollout-1', '2026-12-01T09:30:00.000Z', 4),
      call('rollout-1', '2026-12-01T10:30:00.000Z', 1),
      call('rollout-1', '2026-12-01T11:30:00.000Z', 2),
    ]);
    started('codex-desktop', 'rollout-1', 'todo-a', Date.parse('2026-12-01T10:00:00.000Z'));
    db.prepare(
      `INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at) VALUES (?, '{}', ?, ?)`
    ).run(
      'todo-b',
      JSON.stringify({ adapter: 'codex-desktop', id: 'rollout-1' }),
      Date.parse('2026-12-01T11:00:00.000Z')
    );

    const result = await queryUsage(db, [codex], {
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      bucket: 'day',
      groupBy: 'attribution',
    });

    expect(Object.fromEntries(result.rows.map((row) => [row.group, row.output]))).toEqual({
      'todo:todo-a': 1,
      'todo:todo-b': 6,
    });
  });

  test('a session claimed by a todo keeps the todo label over a plain worker record', async () => {
    db.exec('PRAGMA foreign_keys = OFF');
    await seed('codex', [call('rollout-1', '2026-12-01T10:00:00.000Z', 1)]);
    started('codex-desktop', 'rollout-1', null);
    for (const todo of ['todo-a', 'todo-z'])
      db.prepare(`INSERT INTO neo_todo_sessions (todo_id, target, ref) VALUES (?, '{}', ?)`).run(
        todo,
        JSON.stringify({ adapter: 'codex-desktop', id: 'rollout-1' })
      );

    const result = await queryUsage(db, [codex], {
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      bucket: 'day',
      groupBy: 'attribution',
    });

    expect(result.rows.map((row) => row.group)).toEqual([expect.stringMatching(/^todo:/)]);
  });

  test('range bounds without milliseconds still include the start and exclude the end', async () => {
    await seed('claude', [
      call('a', '2026-12-01T00:00:00.500Z', 1),
      call('a', '2026-12-02T00:00:00.500Z', 2),
    ]);

    const result = await queryUsage(db, [], {
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00Z',
      bucket: 'day',
      groupBy: 'source',
    });

    expect(result.rows.map((row) => row.output)).toEqual([1]);
  });

  test('hourly, daily and source views add up to the same totals', async () => {
    await seed('claude', [
      call('a', '2026-12-01T10:00:00.000Z', 1),
      call('a', '2026-12-01T11:00:00.000Z', 2),
    ]);
    await seed('codex', [call('b', '2026-12-01T23:59:00.000Z', 4)]);
    const range = {
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
    };
    const total = async (bucket: 'hour' | 'day', groupBy: 'source' | 'model') =>
      (await queryUsage(db, [], { ...range, bucket, groupBy })).rows.reduce(
        (sum, row) => sum + row.output,
        0
      );

    expect(await total('hour', 'source')).toBe(7);
    expect(await total('day', 'model')).toBe(7);
  });
});
