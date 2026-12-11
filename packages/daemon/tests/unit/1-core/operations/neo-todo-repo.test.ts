import { approveMatter } from '../../helpers/approved-matter.ts';
import { todoWork, withTodoOperationWork } from '../../helpers/todo-work.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { historicalAsk } from '../../helpers/accepted-ask.ts';
import { existingTodoTarget } from '../../helpers/todo-check-packs.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import {
  CodingTodoPrRepository,
  codingTodoRepository,
  codingTodoDoneWhen,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const draft = {
  plan: false,
  after: [],
  title: 'Fix it',
  doneWhen: 'Merged',
  check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic' } },
  instruction: 'Fix it.',
  named: null,
};
const recordedRepo = (db: Database, todoId: string) =>
  (
    db.prepare('SELECT repo FROM pack_coding_todos WHERE todo_id = ?').get(todoId) as {
      repo: string | null;
    } | null
  )?.repo ?? null;
const askRepo = (db: Database, askId: string) =>
  (db.prepare('SELECT repo FROM neo_matters WHERE id = ?').get(askId) as { repo: string | null })
    .repo;
const codingFor = (db: Database) =>
  ({
    id: 'coding',
    todos: {
      repository: (
        todo: Parameters<typeof codingTodoRepository>[0],
        scope?: Parameters<CodingTodoPrRepository['place']>[0]
      ) => codingTodoRepository(todo, [], scope && new CodingTodoPrRepository(db).place(scope)),
      doneWhen: codingTodoDoneWhen,
    },
  }) as unknown as NeoPack;
const place = {
  machine: 'laptop',
  name: 'ops',
  folder: '/focus/ops',
  remotes: ['git@github.com:lsm/Ops.git'],
};

describe('codingTodoRepository', () => {
  test('reads the repo of a named pull request, then of a named repository', () => {
    expect(
      codingTodoRepository({
        check: {
          pack: 'coding',
          kind: 'pr_merged',
          params: { urls: ['https://github.com/lsm/HyperNeo/pull/7650'] },
        },
        named: null,
      })
    ).toBe('github.com/lsm/hyperneo');
    expect(
      codingTodoRepository({ check: null, named: { repository: 'lsm/open-agent-protocol' } })
    ).toBe('github.com/lsm/open-agent-protocol');
    expect(codingTodoRepository({ check: null, named: { engine: 'codex' } })).toBeNull();
  });

  test('a claimed pull request outranks a named repository', () => {
    expect(
      codingTodoRepository({ check: null, named: { repository: 'lsm/HyperNeo' } }, [
        'https://github.com/lsm/ops/pull/3',
        'https://github.com/lsm/web/pull/4',
      ])
    ).toBe('github.com/lsm/ops');
  });
});

describe('codingTodoRepository', () => {
  test('prefers explicit clues and inherits only a single sibling repository', () => {
    const pr = {
      ...draft,
      check: {
        pack: 'coding',
        kind: 'pr_merged',
        params: { urls: ['https://github.com/lsm/HyperNeo/pull/1'] },
      },
    };
    const started = {
      ...draft,
      check: pendingTodoCheck,
      instruction: 'Go',
      target: { verb: 'start' as const, adapter: 'hyperneo', place },
    };
    expect(codingTodoRepository(pr, [], { ask: 'github.com/lsm/ops', peers: [] })).toBe(
      'github.com/lsm/hyperneo'
    );
    expect(codingTodoRepository(started, [], { ask: null, peers: [] })).toBe('github.com/lsm/ops');
    expect(
      codingTodoRepository(draft, [], {
        ask: 'github.com/lsm/stale',
        peers: ['github.com/lsm/makai'],
      })
    ).toBe('github.com/lsm/makai');
    expect(codingTodoRepository(draft, [], { ask: null, peers: [] })).toBeNull();
  });

  test.each([{ remotes: undefined }, { remotes: [] }, { remotes: ['not a git remote'] }])(
    'a place without a repository does not inherit the ask’s repo %j',
    ({ remotes }) => {
      const folder = { ...place, remotes };
      const started = {
        ...draft,
        check: pendingTodoCheck,
        instruction: 'Go',
        target: { verb: 'start' as const, adapter: 'hyperneo', place: folder },
      };
      const facts = { ask: 'github.com/lsm/ops', peers: [] };
      expect(codingTodoRepository(started, [], facts)).toBeNull();
      expect(
        codingTodoRepository({ ...started, named: { repository: 'synthetic/explicit' } }, [], facts)
      ).toBe('github.com/synthetic/explicit');
    }
  );
});

describe('neo.todo.add repo', () => {
  test('stores the derived repo on the todo while leaving the ask unassigned', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    approveMatter(
      store,
      store.openMatter({
        id: 'ask',
        projectId: null,
        sessionId: 'neo',
        originMessageId: null,
        title: 'Attach PRs',
        sourcePlan: null,
        request: 'Attach PRs',
        createdAt: 1,
      })
    );
    const add = createNeoTodoOperations(
      store,
      new NeoTodoSessionRepository(db),
      {
        readWorkerStatus: async () => null,
        resolveTarget: existingTodoTarget,
        recompute: async (todo, patch) => store.updateTodo(todo, patch, Date.now()),
        advance: async () => {},
        proceed: async () => ({ ok: false as const, reason: 'no' }),
        retry: async () => ({ ok: false as const, reason: 'no' }),
        stop: async () => null,
      },
      () => [codingFor(db), ...createTodoCheckPacks(db).filter((pack) => pack.id !== 'coding')],
      () => null
    ).find((op) => op.name === 'neo.todo.add')!;
    const call = async (input: unknown) =>
      (await add.execute(add.inputSchema.parse(withTodoOperationWork('neo.todo.add', input)), {
        source: 'mcp',
        sessionId: 'neo',
        role: 'neo',
      })) as { ok: true; todo: NeoTodo };
    const first = await call({
      askId: 'ask',
      ...draft,
      check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic' } },
      named: { repository: 'lsm/HyperNeo' },
    });
    expect(recordedRepo(db, first.todo.id)).toBe('github.com/lsm/hyperneo');
    expect(askRepo(db, 'ask')).toBeNull();
    const second = await call({ askId: 'ask', ...draft, title: 'Deploy' });
    expect(recordedRepo(db, second.todo.id)).toBe('github.com/lsm/hyperneo');
    const placed = await call({
      askId: 'ask',
      ...draft,
      title: 'iOS work',
      instruction: 'Go',
      target: { verb: 'start', adapter: 'hyperneo', place: { ...place, remotes: undefined } },
    });
    expect(placed.todo.askId).toBe('ask');
    expect(recordedRepo(db, placed.todo.id)).toBeNull();
    expect(askRepo(db, 'ask')).toBeNull();
    db.close();
  });
});

describe('neo.matter.propose repo', () => {
  test.each(['send', 'bind'] as const)(
    'resolves repository remotes before accepting a %s target',
    async (verb) => {
      const db = new Database(':memory:');
      runMigrations(db, () => {});
      createTables(db);
      const store = new NeoAskTodoRepository(db);
      historicalAsk(store, 'neo', 'Repository worker');
      const packs = createTodoCheckPacks(db);
      const open = createNeoMatterRecordOperations(
        store,
        new NeoTodoSessionRepository(db),
        {
          readWorkerStatus: async () => null,
          resolveTarget: async (ref) => ({
            value: ref,
            workerRemotes: ['git@github.com:example/repo.git'],
          }),
          recompute: async (todo, patch) => store.updateTodo(todo, patch, Date.now()),
          advance: async () => {},
          proceed: async () => ({ ok: false as const, reason: 'no' }),
          retry: async () => ({ ok: false as const, reason: 'no' }),
          stop: async () => null,
        },
        () => null,
        () => true,
        () => [],
        () => packs,
        () => null,
        undefined,
        { gateway: gatewayFor(db), changed: () => {} }
      ).find((op) => op.name === 'neo.matter.propose')!;
      try {
        const input = open.inputSchema.parse({
          title: 'Repository worker',
          sourcePlan: null,
          request: 'Do the work',
          todos: [
            {
              ...draft,
              ...todoWork,
              named: { ...todoWork.named, repository: 'example/repo' },
              check: {
                pack: 'coding',
                kind: 'pr_merged',
                params: { urls: ['https://github.com/example/repo/pull/1'] },
              },
              instruction: 'Do the work',
              target: { verb, ref: { adapter: 'hyperneo', id: 'worker' } },
            },
          ],
        });
        const result = (await open.execute(input, {
          source: 'mcp',
          sessionId: 'neo',
          role: 'neo',
        })) as { ok: boolean; reason?: string };
        expect(result).toMatchObject({ ok: true });
      } finally {
        db.close();
      }
    }
  );

  test('keeps the ask unassigned while its first todo records the repository', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    historicalAsk(store, 'neo', 'Fix login');
    const open = createNeoMatterRecordOperations(
      store,
      new NeoTodoSessionRepository(db),
      {
        readWorkerStatus: async () => null,
        resolveTarget: existingTodoTarget,
        recompute: async (todo, patch) => store.updateTodo(todo, patch, Date.now()),
        advance: async () => {},
        proceed: async () => ({ ok: false as const, reason: 'no' }),
        retry: async () => ({ ok: false as const, reason: 'no' }),
        stop: async () => null,
      },
      () => null,
      () => true,
      () => [],
      () => [codingFor(db), ...createTodoCheckPacks(db).filter((pack) => pack.id !== 'coding')],
      () => null,
      undefined,
      { gateway: gatewayFor(db), changed: () => {} }
    ).find((op) => op.name === 'neo.matter.propose')!;
    const receipt = (await open.execute(
      open.inputSchema.parse({
        title: 'Fix login',
        sourcePlan: null,
        request: 'Fix login',
        todos: [
          { ...draft, ...todoWork, named: { ...todoWork.named, repository: 'lsm/HyperNeo' } },
        ],
      }),
      { source: 'mcp', sessionId: 'neo', role: 'neo' }
    )) as { ok: true; matter: { id: string } };
    expect(askRepo(db, receipt.matter.id)).toBeNull();
    db.close();
  });
});

describe('repository steps on one card', () => {
  const pr = (repo: string, n: number) => ({
    ...draft,
    title: `PR ${repo} ${n}`,
    check: {
      pack: 'coding',
      kind: 'pr_merged',
      params: { urls: [`https://github.com/lsm/${repo}/pull/${n}`] },
    },
  });
  const controls = {
    advance: async () => {},
    proceed: async () => ({ ok: false as const, reason: 'no' }),
    retry: async () => ({ ok: false as const, reason: 'no' }),
    stop: async () => null,
  };
  function setup() {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    const op = (
      ops: { name: string; inputSchema: { parse(v: unknown): unknown }; execute: Function }[],
      name: string
    ) => {
      const found = ops.find((item) => item.name === name)!;
      return async (input: unknown) =>
        found.execute(found.inputSchema.parse(withTodoOperationWork(name, input)), {
          source: 'mcp',
          sessionId: 'neo',
          role: 'neo',
        });
    };
    const openOperation = op(
      createNeoMatterRecordOperations(
        store,
        sessions,
        {
          readWorkerStatus: async () => null,
          ...controls,
          resolveTarget: existingTodoTarget,
          recompute: async (todo, patch) => store.updateTodo(todo, patch, Date.now()),
        },
        () => null,
        () => true,
        () => [],
        () => [codingFor(db), ...createTodoCheckPacks(db).filter((pack) => pack.id !== 'coding')],
        undefined,
        undefined,
        { gateway: gatewayFor(db), changed: () => {} }
      ),
      'neo.matter.propose'
    );
    const open = <T extends { title: string }>(input: T) => {
      historicalAsk(store, 'neo', input.title);
      return openOperation(input);
    };
    const add = op(
      createNeoTodoOperations(
        store,
        sessions,
        {
          readWorkerStatus: async () => null,
          ...controls,
          resolveTarget: existingTodoTarget,
          recompute: async (todo, patch) => store.updateTodo(todo, patch, Date.now()),
        },
        () => [codingFor(db), ...createTodoCheckPacks(db).filter((pack) => pack.id !== 'coding')],
        () => null
      ),
      'neo.todo.add'
    );
    return { db, store, open, add };
  }

  test('one cross-repository request keeps its steps and dependencies on one open card', async () => {
    const { db, store, open, add } = setup();
    try {
      const result = await open({
        title: 'Ship across repositories',
        sourcePlan: null,
        request: 'Keep the approved plan together',
        todos: [pr('HyperNeo', 1), { ...pr('ops', 2), after: [0] }],
      });
      expect(result.matter.status).toBe('open');
      expect(store.listChildMatters(result.matter.id)).toEqual([]);
      const steps = store.listTodos(result.matter.id);
      expect(steps.map((todo) => recordedRepo(db, todo.id))).toEqual([
        'github.com/lsm/hyperneo',
        'github.com/lsm/ops',
      ]);
      expect(steps[1].dependsOn).toEqual([steps[0].id]);
      const extra = await add({ askId: result.matter.id, ...pr('web', 3) });
      expect(extra.todo.askId).toBe(result.matter.id);
      expect(store.getMatter(result.matter.id)?.status).toBe('open');
      expect(store.listChildMatters(result.matter.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a repeated mixed-repository plan keeps both same-named steps exactly once', async () => {
    const { db, store, open } = setup();
    try {
      const input = {
        title: 'Shared plan',
        sourcePlan: null,
        request: 'Keep each result together',
        todos: [pr('HyperNeo', 1), pr('ops', 2)].map((todo) => ({ ...todo, title: 'Notes' })),
      };
      const first = await open(input);
      const again = await open(input);
      expect(again.matter.id).toBe(first.matter.id);
      expect(store.listTodos(first.matter.id).map((todo) => recordedRepo(db, todo.id))).toEqual([
        'github.com/lsm/hyperneo',
        'github.com/lsm/ops',
      ]);
      expect(store.listChildMatters(first.matter.id)).toEqual([]);
      expect(store.getMatter(first.matter.id)?.status).toBe('open');
    } finally {
      db.close();
    }
  });

  test('an existing child remains its own card when another repository is added', async () => {
    const { db, store, open, add } = setup();
    try {
      const original = await open({
        title: 'Historical plan',
        sourcePlan: null,
        request: 'Keep history',
        todos: [pr('HyperNeo', 1)],
      });
      const child = approveMatter(
        store,
        store.openMatter({
          ...original.matter,
          id: 'legacy-child',
          parentId: original.matter.id,
          title: 'Historical child',
        })
      );
      const existing = store.addTodo('legacy', child.id, pr('ops', 2), 2, 'github.com/lsm/ops');
      store.settleMatter(original.matter, 'done', 'Historical settlement', 3);
      const parentTodos = store.listTodos(original.matter.id);
      const added = await add({ askId: child.id, ...pr('web', 3) });
      expect(added.todo.askId).toBe(child.id);
      expect(store.getMatter(child.id)).toMatchObject({
        parentId: original.matter.id,
        status: 'open',
      });
      expect(store.listChildMatters(original.matter.id).map((ask) => ask.id)).toEqual([child.id]);
      expect(store.listChildMatters(child.id)).toEqual([]);
      expect(store.getTodo(existing.id)).toEqual(existing);
      expect(store.listTodos(original.matter.id)).toEqual(parentTodos);
    } finally {
      db.close();
    }
  });
});
