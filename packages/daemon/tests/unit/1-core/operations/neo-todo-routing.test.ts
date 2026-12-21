import { describe, expect, test } from 'bun:test';
import type { ModelInfo } from '@hyperneo/shared';
import type { Provider } from '@hyperneo/shared/provider';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { saveNeoPackPreference } from '../../../../src/lib/neo/preferences.ts';
import { createModelRoutingPack } from '../../../../src/lib/neo/packs/model-routing/pack.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { historicalAsk } from '../../helpers/accepted-ask.ts';
import {
  createTodoCheckPacks,
  existingTodoTarget,
  pendingTodoCheck,
} from '../../helpers/todo-check-packs.ts';
import { judgeMedium } from '../../helpers/model-judge.ts';

const caller: OperationCaller = { source: 'mcp', sessionId: 'synthetic-neo', role: 'neo' };
const NOW = Date.now();
const place = { machine: 'synthetic-machine', folder: '/synthetic/repo', name: 'repo' };
const tight = { harness: 'hyperneo', provider: 'anthropic', model: 'opus' };
const roomy = { harness: 'hyperneo', provider: 'kimi', model: 'k2' };
const startOn = (line: typeof tight) => ({
  verb: 'start' as const,
  adapter: 'hyperneo',
  provider: line.provider,
  model: line.model,
  effort: 'low',
  place,
});
const work = { named: { workKind: 'operate' }, estimate: { steps: 2, by: 'neo' } };

const weekly = (used: number): Provider =>
  ({
    isAvailable: async () => true,
    getAuthStatus: async () => ({ isAuthenticated: true }),
    getUsage: async () => ({
      supported: true,
      provider: 'x',
      windows: [{ label: 'week', used, limit: 100, resetAt: null }],
    }),
  }) as unknown as Provider;

function setup(routingEnabled = true, peers: string[] = [], catalog?: () => Promise<never[]>) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const ask = historicalAsk(store, caller.sessionId!, 'Plan');
  const sessions = new NeoTodoSessionRepository(db);
  const providers: Record<string, Provider> = { anthropic: weekly(80), kimi: weekly(10) };
  const deps = {
    database: () => db,
    provider: (id: string) => providers[id],
    models: () =>
      [tight, roomy].map(
        ({ model, provider }) => ({ id: model, alias: model, provider }) as ModelInfo
      ),
    readDeadlineMs: catalog ? 10 : undefined,
    startModels: (id: string) =>
      id === 'codex-desktop'
        ? (catalog?.() ??
          Promise.resolve([
            {
              id: 'native',
              aliases: ['Native Model'],
              efforts: ['low', 'medium', 'high'],
              isDefault: true,
            },
          ]))
        : undefined,
    daemons: () => peers,
    workAdapters: async (daemon?: string) => ({
      ok: true,
      value: [
        {
          id: 'codex-desktop',
          capabilities: ['start'],
          identity: { fixedProvider: 'openai', configurable: true },
          ...(daemon
            ? { startModels: [{ id: 'native-' + daemon, provider: 'openai', efforts: ['medium'] }] }
            : {}),
          ...(peers.length
            ? {
                usage: {
                  fiveHour: { usedPercent: 21, resetAt: new Date(NOW + 3600000).toISOString() },
                  weekly: {
                    usedPercent: daemon ? 37 : 15,
                    resetAt: new Date(NOW + (daemon === 'near' ? 1.3 : 7) * 86400000).toISOString(),
                  },
                  checkedAt: NOW,
                },
              }
            : {}),
        },
      ],
    }),
    now: () => NOW,
    judge: judgeMedium,
  };
  const routing = createModelRoutingPack(deps);
  const packs = [...createTodoCheckPacks(db), routing];
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 0, perGroup: 0 }),
    write: gatewayFor(db).run.bind(gatewayFor(db)),
    store,
    sessions,
    packs: () => packs,
    tell: async () => {},
    attend: async () => {},
    changed: () => {},
    invoke: async () => ({ kind: 'completed', value: { ok: true, value: {} } }),
  });
  const enabledPacks = () => (routingEnabled ? packs : packs.filter((pack) => pack !== routing));
  const controls = {
    ...runner,
    resolveTarget: existingTodoTarget,
    enabledPacks,
    identity: async (adapter: string) => ({
      configurable: true,
      fixedProvider: adapter === 'codex-desktop' ? 'openai' : undefined,
    }),
  };
  const gateway = gatewayFor(db);
  const operations = wireNeoTodoMutations(
    (writeHold) =>
      createNeoTodoOperations(
        store,
        sessions,
        controls,
        () => packs,
        () => null,
        undefined,
        undefined,
        writeHold
      ),
    {
      gateway,
      write: gateway.run.bind(gateway),
      packs: () => packs,
      enabledPacks,
      artifact: () => null,
      userFolder: '/synthetic/user',
      stop: async () => null,
      resolveTarget: existingTodoTarget,
      advance: async () => {},
      changed: () => {},
      project: async (todos) => [...todos],
    }
  );
  const invoke = async (name: string, input: unknown) => {
    const op = [...operations, ...(routing.operations ?? [])].find((o) => o.name === name)!;
    return (await op.execute(op.inputSchema.parse(input), caller)) as {
      ok?: boolean;
      reason?: string;
      todo: NeoTodo;
      rankingId?: string;
    };
  };
  const rank = async (lines: (typeof tight)[]) =>
    (await invoke('neo.model.rank', { kind: 'operate', ...work, plan: false, lines })).rankingId!;
  const add = async (title: string, extra: Record<string, unknown>) =>
    (
      await invoke('neo.todo.add', {
        askId: ask.id,
        title,
        check: pendingTodoCheck,
        instruction: `Do ${title}.`,
        plan: false,
        after: [],
        ...work,
        ...extra,
      })
    ).todo;
  const routingOf = (id: string) => store.getTodo(id)?.named?.routing;
  return { db, store, sessions, ask, invoke, rank, add, routingOf, providers };
}

describe('named.routing on neo.todo.add', () => {
  test('a fully named start keeps its identity and warns when the provider runs out before reset, naming where other work goes', async () => {
    const { db, providers, invoke, ask, sessions } = setup();
    try {
      providers.anthropic = {
        ...weekly(0),
        getUsage: async () => ({
          supported: true,
          provider: 'x',
          windows: [
            {
              label: '7 days',
              used: 57,
              limit: 100,
              resetAt: new Date(NOW + 6 * 86400000).toISOString(),
            },
          ],
        }),
      } as unknown as Provider;
      const result = await invoke('neo.todo.add', {
        askId: ask.id,
        title: 'Named',
        check: pendingTodoCheck,
        instruction: 'Do Named.',
        plan: false,
        after: [],
        ...work,
        target: startOn(tight),
      });
      expect(result.ok).toBe(true);
      expect(sessions.get(result.todo.id)).toMatchObject({ provider: 'anthropic', model: 'opus' });
      expect((result as { warning?: string }).warning).toContain('anthropic usage is low');
      expect((result as { warning?: string }).warning).toContain('Other work is going to kimi');
    } finally {
      db.close();
    }
  });

  test('an unpinned start stores the line with more room and its ranking', async () => {
    const { db, add, sessions, routingOf } = setup();
    try {
      const todo = await add('Automatic', {
        target: { verb: 'start', adapter: 'hyperneo', place },
      });
      expect(sessions.get(todo.id)).toMatchObject({
        provider: 'kimi',
        model: 'k2',
        effort: 'medium',
      });
      expect(routingOf(todo.id)).toMatchObject({
        rankedFirst: { login: 'kimi', reason: expect.stringContaining('10% used') },
        admitted: true,
      });
    } finally {
      db.close();
    }
  });

  test('adapter-only starts compare two attached daemons by reset time and keep explicit places', async () => {
    const { db, add, sessions, routingOf } = setup(true, ['far', 'near']);
    try {
      const target = { verb: 'start', adapter: 'codex-desktop' };
      const todo = await add('Most room before reset', { target });
      expect(sessions.get(todo.id)).toMatchObject({
        place: { daemon: 'near' },
        model: 'native-near',
        effort: 'medium',
      });
      expect(routingOf(todo.id)).toMatchObject({
        rankedFirst: { login: 'codex-desktop@near', reason: expect.stringContaining('1.3 days') },
        admitted: true,
      });
      const fixed = await add('Stay here', { target: { ...target, place } });
      expect(sessions.get(fixed.id)).toMatchObject({ place });
      expect(routingOf(fixed.id)).toMatchObject({ line: { daemon: null } });
    } finally {
      db.close();
    }
  });

  test('a timed out Codex catalog allows a saved route but a successful empty catalog does not', async () => {
    for (const timeout of [true, false]) {
      const { db, invoke, ask, sessions } = setup(true, [], () =>
        timeout ? new Promise<never[]>(() => {}) : Promise.resolve([])
      );
      try {
        const line = {
          harness: 'codex-desktop',
          provider: 'openai',
          model: 'saved',
          effort: 'high',
        };
        saveNeoPackPreference(
          db,
          'model-routing',
          { kind: 'global', key: '' },
          'routes',
          [{ kind: 'operate', lines: [line] }],
          NOW
        );
        const result = await invoke('neo.todo.add', {
          askId: ask.id,
          title: 'Saved route',
          instruction: 'Use the saved route.',
          check: pendingTodoCheck,
          plan: false,
          after: [],
          ...work,
          target: { verb: 'start', adapter: line.harness },
        });
        if (timeout) {
          expect(result.ok).toBe(true);
          expect(sessions.get(result.todo.id)).toMatchObject({ model: 'saved', effort: 'high' });
        } else expect(result.reason).toContain('no matching models');
      } finally {
        db.close();
      }
    }
  });

  test('honors partial selections and the fixed driver catalog', async () => {
    const { db, add, sessions, routingOf } = setup();
    try {
      const chosen = await add('Partial', {
        target: { verb: 'start', adapter: 'hyperneo', model: 'opus', effort: 'high', place },
      });
      expect(sessions.get(chosen.id)).toMatchObject({
        provider: 'anthropic',
        model: 'opus',
        effort: 'high',
      });
      const alias = await add('Native alias', {
        target: { verb: 'start', adapter: 'codex-desktop', model: 'native model', place },
        estimate: undefined,
      });
      expect(sessions.get(alias.id)).toMatchObject({ model: 'native', effort: 'medium' });
      const pinned = await add('Provider only', {
        target: { verb: 'start', adapter: 'hyperneo', provider: 'anthropic', place },
      });
      expect(routingOf(pinned.id)).toMatchObject({ automatic: true, providerPinned: true });
      const native = await add('Native', {
        target: { verb: 'start', adapter: 'codex-desktop', place },
      });
      expect(sessions.get(native.id)).toMatchObject({
        provider: 'openai',
        model: 'native',
        effort: 'medium',
      });
      expect(routingOf(native.id)).toMatchObject({
        admitted: true,
        rankedFirst: { reason: 'usage unknown' },
      });
    } finally {
      db.close();
    }
  });

  test('a repository rule excludes the roomier provider and an exhausted ranking writes nothing', async () => {
    const { db, add, ask, sessions, store, invoke } = setup();
    try {
      const never = { repos: ['sample/project'] };
      const scope = { kind: 'global' as const, key: '' };
      const input = {
        ...work,
        check: {
          ...pendingTodoCheck,
          params: { url: 'https://github.com/sample/project/pull/1#pullrequestreview-1' },
        },
        named: { ...work.named, repository: 'sample/project' },
        target: { verb: 'start', adapter: 'hyperneo', place },
      };
      saveNeoPackPreference(db, 'model-routing', scope, 'rules', [{ line: roomy, never }], NOW);
      const allowed = await add('Allowed', input);
      expect(sessions.get(allowed.id)).toMatchObject({ provider: 'anthropic' });
      db.prepare('INSERT OR REPLACE INTO pack_coding_todos (todo_id, repo) VALUES (?, ?)').run(
        allowed.id,
        'github.com/sample/project'
      );
      saveNeoPackPreference(
        db,
        'model-routing',
        scope,
        'rules',
        [tight, roomy].map((line) => ({ line, never })),
        NOW
      );
      expect(
        await invoke('neo.todo.add', {
          ...work,
          target: { verb: 'start', adapter: 'hyperneo' },
          askId: ask.id,
          title: 'Refused',
          instruction: 'Do it.',
          check: pendingTodoCheck,
          plan: false,
          after: [],
        })
      ).toMatchObject({ ok: false, reason: expect.stringContaining('excluded by a rule') });
      expect(store.listTodos(ask.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('two rankings before one add record the one whose id was passed', async () => {
    const { db, rank, add, routingOf } = setup();
    try {
      const both = await rank([tight, roomy]);
      const alone = await rank([tight]);
      const followed = await add('Followed', { target: startOn(roomy), rankingId: both });
      const other = await add('Other', { target: startOn(roomy), rankingId: alone });
      expect(routingOf(followed.id)).toMatchObject({
        line: { harness: 'hyperneo', provider: 'kimi', model: 'k2', effort: 'low' },
        login: 'kimi',
        rankedFirst: { login: 'kimi' },
        admitted: true,
      });
      expect(routingOf(other.id)).toMatchObject({
        rankedFirst: { login: 'anthropic' },
        admitted: false,
      });
    } finally {
      db.close();
    }
  });

  test('a ranking without sizing inputs still has an id the add records', async () => {
    const { db, invoke, add, routingOf } = setup();
    try {
      const { rankingId } = await invoke('neo.model.rank', {
        kind: 'general',
        lines: [tight, roomy],
      });
      expect(rankingId).toEqual(expect.any(String));
      const todo = await add('Unsized', { target: startOn(roomy), rankingId });
      expect(routingOf(todo.id)).toMatchObject({ rankedFirst: { login: 'kimi' }, admitted: true });
    } finally {
      db.close();
    }
  });

  test('no or unknown ranking id leaves rankedFirst and admitted unknown', async () => {
    const { db, add, routingOf } = setup();
    try {
      const plain = await add('Plain', { target: startOn(roomy) });
      const stale = await add('Stale', { target: startOn(roomy), rankingId: 'gone' });
      for (const todo of [plain, stale])
        expect(routingOf(todo.id)).toMatchObject({
          rankedFirst: null,
          admitted: null,
        });
    } finally {
      db.close();
    }
  });

  test('a send, or no target, records nothing; Neo cannot write routing itself', async () => {
    const { db, add, routingOf, invoke, ask } = setup();
    try {
      const send = await add('Send', {
        target: { ...startOn(roomy), verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } },
      });
      const none = await add('None', {});
      expect(routingOf(send.id)).toBeUndefined();
      expect(routingOf(none.id)).toBeUndefined();
      await expect(
        invoke('neo.todo.add', {
          askId: ask.id,
          title: 'Forged',
          check: pendingTodoCheck,
          instruction: 'Do it.',
          plan: false,
          after: [],
          ...work,
          named: { workKind: 'operate', routing: { size: 'small' } },
        })
      ).rejects.toThrow();
    } finally {
      db.close();
    }
  });
});

describe('named.routing on neo.todo.edit, written with the session target', () => {
  test('with model-routing disabled, add and edit record nothing', async () => {
    const { db, invoke, add, routingOf, sessions } = setup(false);
    try {
      const added = await add('Added', { target: startOn(roomy), rankingId: 'any' });
      const later = await add('Later', {});
      expect(
        await invoke('neo.todo.edit', {
          todoId: later.id,
          instruction: 'Do it.',
          target: startOn(roomy),
        })
      ).toMatchObject({ ok: true });
      expect(sessions.get(later.id)).toMatchObject({ verb: 'start', provider: 'kimi' });
      expect(routingOf(added.id)).toBeUndefined();
      expect(routingOf(later.id)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('a targetless todo given a start target gets its routing, and a refused retarget keeps it', async () => {
    const { db, invoke, add, rank, routingOf, sessions } = setup();
    try {
      const todo = await add('Later', {});
      const id = await rank([tight, roomy]);
      expect(
        await invoke('neo.todo.edit', {
          todoId: todo.id,
          instruction: 'Do it.',
          target: startOn(roomy),
          rankingId: id,
        })
      ).toMatchObject({ ok: true });
      expect(sessions.get(todo.id)).toMatchObject({ verb: 'start', provider: 'kimi' });
      const routed = routingOf(todo.id);
      expect(routed).toMatchObject({ login: 'kimi', admitted: true });
      expect(
        await invoke('neo.todo.edit', {
          todoId: todo.id,
          instruction: 'Do it.',
          target: startOn(tight),
        })
      ).toMatchObject({ ok: false, reason: expect.stringContaining('has_work') });
      expect(routingOf(todo.id)).toEqual(routed);
      expect(sessions.get(todo.id)).toMatchObject({ provider: 'kimi' });
    } finally {
      db.close();
    }
  });

  const removedWithRouting = async (world: ReturnType<typeof setup>, title: string) => {
    const todo = await world.add(title, { target: startOn(tight) });
    expect(world.routingOf(todo.id)).toMatchObject({ login: 'anthropic' });
    world.db.prepare('DELETE FROM neo_todo_sessions WHERE todo_id = ?').run(todo.id);
    world.store.updateTodo(world.store.getTodo(todo.id)!, { state: 'removed', reason: 'x' }, NOW);
    return todo;
  };

  test('a removed todo with stale routing gets a new record on a start and none on a send', async () => {
    const world = setup();
    const { db, store, sessions, invoke, routingOf } = world;
    try {
      const started = await removedWithRouting(world, 'Restart');
      expect(
        await invoke('neo.todo.edit', {
          todoId: started.id,
          instruction: 'Again.',
          target: startOn(roomy),
        })
      ).toMatchObject({ ok: true });
      expect(sessions.get(started.id)).toMatchObject({ provider: 'kimi' });
      expect(routingOf(started.id)).toMatchObject({ login: 'kimi', rankedFirst: null });
      const sent = await removedWithRouting(world, 'Resend');
      expect(
        await invoke('neo.todo.edit', {
          todoId: sent.id,
          instruction: 'Again.',
          target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } },
        })
      ).toMatchObject({ ok: true });
      expect(sessions.get(sent.id)).toMatchObject({ verb: 'send' });
      expect(routingOf(sent.id)).toBeUndefined();
      expect(store.getTodo(sent.id)?.named).toMatchObject({ workKind: 'operate' });
    } finally {
      db.close();
    }
  });

  test('a desktop-control todo restored with a start is left unrouted', async () => {
    const world = setup();
    const { db, sessions, invoke, routingOf } = world;
    try {
      const todo = await removedWithRouting(world, 'Desktop');
      db.prepare('UPDATE neo_todos SET desktop_apps = ? WHERE id = ?').run(
        '[{"bundleId":"com.apple.finder","name":"Finder"}]',
        todo.id
      );
      expect(
        await invoke('neo.todo.edit', {
          todoId: todo.id,
          instruction: 'Again.',
          target: { verb: 'start', adapter: 'hyperneo', place },
        })
      ).toMatchObject({ ok: true });
      expect(sessions.get(todo.id)).toMatchObject({ verb: 'start' });
      expect(routingOf(todo.id)).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
