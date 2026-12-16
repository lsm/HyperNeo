import { CodingTodoPrRepository } from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createCodingIssueTracker } from '../../../../src/lib/neo/packs/coding/issue-tracker.ts';
import {
  planNeoTrackerMirror,
  planNeoTrackerOwners,
} from '../../../../src/lib/neo/tracker-mirror-plan.ts';
import type { NeoTrackerAdapter } from '../../../../src/lib/neo/pack-contract.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import type { SpawnFn, SpawnProcess } from '../../../../src/lib/runtime-spawn/index.ts';

const ownerCreatedAt = Date.UTC(2026, 0, 1);
let db: Database, store: NeoAskTodoRepository;
beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'synthetic',
    originMessageId: null,
    title: 'Plan',
    request: 'Private details',
    createdAt: ownerCreatedAt,
  });
});
afterEach(() => db.close());
const add = (id: string, repo: string) => {
  store.addTodo(
    id,
    'ask',
    { title: id, instruction: null, named: null, check: null, doneWhen: 'Done' },
    ownerCreatedAt + 1,
    repo
  );
};
const readTodos = (askId: string) => store.listTodosForMatters([askId]);
const response = (data: unknown): SpawnProcess => ({
  stdout: new Response(JSON.stringify(data)).body,
  stderr: new Response('').body,
  exited: Promise.resolve(0),
  exitCode: 0,
  kill: () => {},
});
const prefer = (repo: string, on = true) =>
  db
    .prepare(
      "INSERT INTO neo_pack_preferences VALUES ('coding','repo',?,'mirror_issues',?,'human',1)"
    )
    .run(repo, String(on));
const ownersOf = (askId = 'ask') =>
  planNeoTrackerOwners([store.getMatter(askId)!], readTodos(askId));
const homesOf = async (adapter: NeoTrackerAdapter) =>
  Object.fromEntries(await adapter.homes(ownersOf()));
const plansOf = async (adapter: NeoTrackerAdapter) =>
  planNeoTrackerMirror(
    ownersOf(),
    readTodos('ask'),
    [],
    [{ adapter, homes: await adapter.homes(ownersOf()) }]
  );
const tracker = (
  spawn: SpawnFn = () => {
    throw new Error('Unexpected gh');
  }
) =>
  createCodingIssueTracker({
    facts: (askIds) => new CodingTodoPrRepository(db).readTrackerFacts(askIds),
    createdAt: async (marker) => {
      const [, kind, id] = marker.split(':');
      return (kind === 'ask' ? store.getMatter(id!) : store.getTodo(id!))?.createdAt ?? null;
    },
    spawn,
  });
const item = {
  home: 'example/one',
  title: 'Plan',
  body: 'Plan\n\n<!-- hyperneo:ask:ask -->',
  marker: 'hyperneo:ask:ask',
};

test.each([1, 12])('homes for %i todos are one background read', async (count) => {
  prefer('example/one');
  for (let i = 0; i < count; i++) add(`todo-${i}`, 'github.com/example/one');
  const adapter = tracker();
  const owners = ownersOf();
  const prepared = spyOn(db, 'prepare');
  const calls = spyOn(DbGateway.prototype, 'call');
  try {
    const homes = await adapter.homes(owners);
    expect(homes.size).toBe(count + 1);
    expect(new Set(homes.values())).toEqual(new Set(['example/one']));
    expect(calls.mock.calls.map(([op, method]) => `${op.name}.${String(method)}`)).toEqual([
      'coding.todoPrReads.trackerFacts',
    ]);
    const todoReads = prepared.mock.calls.filter(([sql]) => /neo_todos/.test(sql));
    expect(todoReads).toHaveLength(1);
  } finally {
    prepared.mockRestore();
    calls.mockRestore();
  }
});

test('no owners ask the database nothing', async () => {
  const calls = spyOn(DbGateway.prototype, 'call');
  try {
    expect((await tracker().homes([])).size).toBe(0);
    expect(calls).not.toHaveBeenCalled();
  } finally {
    calls.mockRestore();
  }
});

test('tracker homes preserve canonical empty and historical fallback facts', async () => {
  prefer('example/one');
  prefer('example/history');
  db.prepare('UPDATE neo_matters SET repo = ? WHERE id = ?').run(
    'github.com/example/history',
    'ask'
  );
  add('empty', '');
  add('canonical', 'github.com/example/one');
  store.addTodo(
    'inherited',
    'ask',
    { title: 'Inherited', instruction: null, named: null, check: null, doneWhen: 'Done' },
    ownerCreatedAt + 2
  );
  expect(await homesOf(tracker())).toEqual({
    'hyperneo:ask:ask': 'example/one',
    'hyperneo:todo:canonical': 'example/one',
    'hyperneo:todo:inherited': 'example/history',
  });
});

test.each(['unset', 'off'])('preference %s creates nothing', async (preference) => {
  add('one', 'github.com/example/one');
  if (preference === 'off') prefer('example/one', false);
  expect(await plansOf(tracker())).toEqual([]);
});

test('a cross-repo plan has one parent in the first enabled repository', async () => {
  add('one', 'github.com/example/one');
  add('two', 'https://github.com/Example/Two.git');
  prefer('example/two');
  expect(await homesOf(tracker())).toEqual({
    'hyperneo:ask:ask': 'example/two',
    'hyperneo:todo:two': 'example/two',
  });
  prefer('github.com/example/one');
  const plans = await plansOf(tracker());
  expect(plans.map((plan) => [plan.row.ownerKind, plan.item.home])).toEqual([
    ['ask', 'example/one'],
    ['todo', 'example/one'],
    ['todo', 'example/two'],
  ]);
});

test('create, marker lookup, sub-issue link and close use REST fields', async () => {
  const calls: string[][] = [];
  const replies: unknown[] = [
    { private: true },
    { id: 10, number: 1 },
    [{ id: 10, number: 1, body: item.body }],
    { id: 20, number: 2 },
    [],
    {},
    {},
    {},
  ];
  const adapter = tracker((args) => {
    calls.push(args);
    return response(replies.shift());
  });
  expect(await adapter.create(item)).toEqual({ ref: 'example/one#1' });
  expect(await adapter.find(item.marker, item.home)).toBe('example/one#1');
  expect(await adapter.link('example/one#1', 'example/two#2')).toBe(true);
  expect(await adapter.close('example/one#1', 'completed')).toBe(true);
  expect(await adapter.close('example/two#2', 'not_planned')).toBe(true);
  expect(calls[1]).toEqual(
    expect.arrayContaining(['repos/example/one/issues', 'title=Plan', `body=${item.body}`])
  );
  expect(calls[5]).toEqual(
    expect.arrayContaining(['repos/example/one/issues/1/sub_issues', 'sub_issue_id=20'])
  );
  expect(calls[6]).toContain('state_reason=completed');
  expect(calls[7]).toContain('state_reason=not_planned');
});

test('an existing sub-issue link is idempotent', async () => {
  let calls = 0;
  const adapter = tracker(() =>
    response(++calls === 1 ? { id: 20, number: 2 } : [[{ id: 20, number: 2 }]])
  );
  expect(await adapter.link('example/one#1', 'example/two#2')).toBe(true);
  expect(calls).toBe(2);
});

test('a timed-out create kills its gh subprocess', async () => {
  let finish!: (code: number) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let calls = 0;
  const kill = mock(() => finish(137));
  const adapter = tracker(() => {
    if (++calls === 1) return response({ private: true });
    entered();
    return {
      stdout: null,
      stderr: null,
      exited: new Promise((resolve) => {
        finish = resolve;
      }),
      exitCode: null,
      kill,
    };
  });
  jest.useFakeTimers();
  try {
    const creating = adapter.create(item);
    const failed = creating.then(
      () => null,
      (error: unknown) => error
    );
    await started;
    jest.advanceTimersByTime(30_000);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(await failed).toBeInstanceOf(Error);
  } finally {
    jest.useRealTimers();
  }
});

test('a later gh subprocess is killed at the shared adapter deadline', async () => {
  let finish!: (code: number) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let calls = 0;
  const kill = mock(() => finish(137));
  const adapter = tracker(() => {
    if (++calls === 1)
      return {
        ...response({ id: 20, number: 2 }),
        exited: new Promise((resolve) => setTimeout(() => resolve(0), 15_000)),
      };
    entered();
    return {
      stdout: null,
      stderr: null,
      exited: new Promise((resolve) => {
        finish = resolve;
      }),
      exitCode: null,
      kill,
    };
  });
  jest.useFakeTimers();
  try {
    const linking = adapter.link('example/one#1', 'example/two#2');
    const failed = linking.then(
      () => null,
      (error: unknown) => error
    );
    jest.advanceTimersByTime(15_000);
    await started;
    jest.advanceTimersByTime(15_000);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(await failed).toBeInstanceOf(Error);
  } finally {
    jest.useRealTimers();
  }
});

test('recovery stops before listing issues when the owner is gone', async () => {
  await expect(tracker().find('hyperneo:todo:missing', item.home)).rejects.toThrow(
    'Tracker owner is unavailable'
  );
});

test('marker recovery paginates issues and ignores pull requests', async () => {
  let pages = 0;
  const adapter = tracker(() =>
    response(
      ++pages === 1
        ? Array.from({ length: 100 }, (_, index) => ({
            id: index,
            number: index + 1,
            body: item.body,
            pull_request: {},
          }))
        : [{ id: 101, number: 101, body: item.body }]
    )
  );
  expect(await adapter.find(item.marker, item.home)).toBe('example/one#101');
  expect(pages).toBe(2);
});

test('a failed recovery lookup throws instead of allowing a duplicate create', async () => {
  const adapter = tracker(() => ({
    stdout: null,
    stderr: new Response('Permission denied').body,
    exited: Promise.resolve(1),
    exitCode: 1,
    kill: () => {},
  }));
  await expect(adapter.find(item.marker, item.home)).rejects.toThrow('Permission denied');
});

test('recovery bounds history by the recorded owner creation time', async () => {
  let request: string[] = [];
  const adapter = tracker((args) => {
    request = args;
    return response([]);
  });
  expect(await adapter.find(item.marker, item.home)).toBeNull();
  expect(request).toContain('since=2025-12-31T00:00:00Z');
});

test('a public repository creates nothing and reports public_repository', async () => {
  const calls: string[][] = [];
  const adapter = tracker((args) => {
    calls.push(args);
    return response(args.includes('POST') ? { id: 10, number: 1 } : { private: false });
  });
  expect(await adapter.create(item)).toEqual({
    reason: 'public_repository: issue mirroring is for private repositories only',
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain('repos/example/one');
  expect(calls[0]).not.toContain('POST');
  expect(calls[0]).not.toContain(`body=${item.body}`);
});

test('a private repository creates as before', async () => {
  const calls: string[][] = [];
  const adapter = tracker((args) => {
    calls.push(args);
    return response(args.includes('POST') ? { id: 10, number: 1 } : { private: true });
  });
  expect(await adapter.create(item)).toEqual({ ref: 'example/one#1' });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain('repos/example/one');
  expect(calls[1]).toEqual(
    expect.arrayContaining(['repos/example/one/issues', 'POST', `body=${item.body}`])
  );
});

test('recovery finds a marker when the owner clock is five minutes ahead', async () => {
  const issueUpdatedAt = ownerCreatedAt - 5 * 60_000;
  const adapter = tracker((args) => {
    const since = args.find((arg) => arg.startsWith('since='))!.slice('since='.length);
    return response(
      Date.parse(since) <= issueUpdatedAt ? [{ id: 10, number: 1, body: item.body }] : []
    );
  });
  expect(await adapter.find(item.marker, item.home)).toBe('example/one#1');
});
