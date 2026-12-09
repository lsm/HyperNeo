import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createNeoOperations } from '../../helpers/neo-service.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import { readHeldNeoNotes } from '../../../../src/storage/repositories/neo-wake-queue-repository.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import type { MessageHub } from '@hyperneo/shared';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';

let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
const human: OperationCaller = { source: 'rpc', principal: 'local' };
const scope = { kind: 'repo', key: 'synthetic/repo' };
const setting = { pack: 'coding', scope, key: 'mergePolicy', value: 'review_bot' };
beforeEach(async () => {
  db = await createTestDb();
  await db.createSession(createTestSession('neo:root'));
  service = createNeoService(
    db,
    {} as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  service.repo.reserveBinding({ sessionId: 'neo:root', kind: 'neo', projectId: null });
});
afterEach(() => {
  service.dispose();
  db.close();
});
const invoke = (name: string, input: unknown, caller = human) =>
  invokeOperation(createOperationRegistry(createNeoOperations(service)), name, input, caller);

describe('pack setting changes wait for a Neo attention round', () => {
  test('holds one P4 note per real change and refreshes the stored prompt', async () => {
    const live = createNeoService(
      db,
      {
        updateSession: async (id: string, updates: object) => db.updateSession(id, updates),
      } as unknown as SessionManager,
      { event: mock(() => {}) } as unknown as MessageHub,
      new InternalEventBus<DaemonInternalEventMap>()
    );
    const held = () => readHeldNeoNotes(db.getDatabase(), 'neo:root');
    const run = (input: unknown) =>
      invokeOperation(
        createOperationRegistry(createNeoOperations(live)),
        'pack.preferences.set',
        input,
        human
      );
    const humanStep = {
      pack: 'delegation',
      scope: { kind: 'global', key: '' },
      key: 'humanStep',
      value: 'phoneOnly',
    };
    expect(await run(humanStep)).toMatchObject({ value: { ok: true } });
    expect(held()).toMatchObject([
      {
        level: 4,
        kind: 'preference.changed',
        text: expect.stringContaining(
          'humanStep (global) changed from unset (default) to "phoneOnly"'
        ),
      },
    ]);
    expect(db.getSession('neo:root')!.config.systemPrompt).toContain(
      '"key":"humanStep","value":"phoneOnly"'
    );
    expect(await run(humanStep)).toMatchObject({ value: { ok: true } });
    expect(held()).toHaveLength(1);
    expect(await run({ ...humanStep, value: 'computer' })).toMatchObject({ value: { ok: true } });
    expect(held()).toHaveLength(2);
    expect(held().map(({ text }) => text)).toContainEqual(
      expect.stringContaining('changed from "phoneOnly" to "computer"')
    );
    expect(await run({ ...setting, scope: { kind: 'global', key: '' } })).toMatchObject({
      value: { ok: true },
    });
    expect(await run(setting)).toMatchObject({ value: { ok: true } });
    expect(held()).toHaveLength(4);
    expect(held().map(({ text }) => text)).toContainEqual(
      expect.stringContaining(
        'mergePolicy (repo synthetic/repo) changed from unset (default) to "review_bot"'
      )
    );
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo:root' })
    ).toEqual([]);
    expect(db.getSession('neo:root')!.config.systemPrompt).toContain(
      '"scope":{"kind":"repo","key":"synthetic/repo"},"key":"mergePolicy","value":"review_bot"'
    );
    live.dispose();
  });
});

describe('pack settings operations', () => {
  const watch = {
    pack: 'coding',
    scope: { kind: 'global', key: '' },
    key: 'watchedRepos',
    value: [],
    setBy: 'upgrade',
    setAt: expect.any(Number),
  };
  test('human saves a declared setting with provenance, and anyone reads it in get/list/snapshot', async () => {
    expect(await invoke('pack.preferences.get', setting)).toMatchObject({
      value: { preference: null },
    });
    expect(await invoke('pack.preferences.set', setting)).toMatchObject({ value: { ok: true } });
    const preference = {
      pack: 'coding',
      scope,
      key: 'mergePolicy',
      value: 'review_bot',
      setBy: 'human',
      setAt: expect.any(Number),
    };
    expect(await invoke('pack.preferences.get', setting, { source: 'mcp' })).toMatchObject({
      value: { preference },
    });
    expect(await invoke('pack.preferences.list', {}, { source: 'mcp' })).toMatchObject({
      value: { preferences: [watch, preference] },
    });
    expect(await invoke('neo.snapshot', {})).toMatchObject({
      value: { packPreferences: [watch, preference] },
    });
    expect(await invoke('pack.preferences.set', { ...setting, value: 'human' })).toMatchObject({
      value: { ok: true },
    });
    expect(await invoke('pack.preferences.list', {})).toMatchObject({
      value: { preferences: [watch, { ...preference, value: 'human' }] },
    });
  });
  test('retired settings do not appear in get or list', async () => {
    db.getDatabase()
      .prepare(`INSERT INTO neo_pack_preferences
      (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
      VALUES ('coding', 'global', '', 'sessionStrategy', '"per_pr"', 'human', 1)`)
      .run();
    const retired = { pack: 'coding', scope: { kind: 'global', key: '' }, key: 'sessionStrategy' };
    expect(await invoke('pack.preferences.get', retired)).toMatchObject({
      value: { preference: null },
    });
    expect(await invoke('pack.preferences.list', { pack: 'coding' })).toMatchObject({
      value: { preferences: [watch] },
    });
    expect(await invoke('pack.preferences.list', {})).toMatchObject({
      value: { preferences: [watch] },
    });
  });
  test('retired settings are absent from the Neo prompt and human snapshot', async () => {
    db.getDatabase()
      .prepare(`INSERT INTO neo_pack_preferences
        (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
        VALUES ('coding', 'global', '', 'sessionStrategy', '"per_pr"', 'human', 1)`)
      .run();
    const live = createNeoService(
      db,
      {
        updateSession: async (id: string, updates: object) => db.updateSession(id, updates),
      } as unknown as SessionManager,
      { event: mock(() => {}) } as unknown as MessageHub,
      new InternalEventBus<DaemonInternalEventMap>()
    );
    await live.refreshPackPreferences();
    expect(db.getSession('neo:root')!.config.systemPrompt).not.toContain('sessionStrategy');
    expect(await invoke('neo.snapshot', {})).toMatchObject({
      value: { packPreferences: [watch] },
    });
    live.dispose();
  });
  test('core session reuse remains visible in preference reads, prompt and snapshot', async () => {
    const core = {
      pack: 'core',
      scope: { kind: 'project', key: 'synthetic' },
      key: 'sessionReuse',
      value: 'per_todo',
    };
    expect(await invoke('pack.preferences.set', core)).toMatchObject({ value: { ok: true } });
    expect(await invoke('pack.preferences.get', core)).toMatchObject({
      value: { preference: core },
    });
    expect(await invoke('pack.preferences.list', {})).toMatchObject({
      value: { preferences: [watch, core] },
    });
    const live = createNeoService(
      db,
      {
        updateSession: async (id: string, updates: object) => db.updateSession(id, updates),
      } as unknown as SessionManager,
      { event: mock(() => {}) } as unknown as MessageHub,
      new InternalEventBus<DaemonInternalEventMap>()
    );
    await live.refreshPackPreferences();
    expect(db.getSession('neo:root')!.config.systemPrompt).toContain(
      '"key":"sessionReuse","value":"per_todo"'
    );
    expect(await invoke('neo.snapshot', {})).toMatchObject({
      value: { packPreferences: [watch, core] },
    });
    live.dispose();
  });
  test('the MCP snapshot has no packPreferences', async () => {
    expect(await invoke('pack.preferences.set', setting)).toMatchObject({ value: { ok: true } });
    const snapshot = await invoke(
      'neo.snapshot',
      {},
      {
        source: 'mcp',
        role: 'neo',
        sessionId: 'neo:root',
      }
    );
    expect(snapshot.kind).toBe('completed');
    if (snapshot.kind !== 'completed') throw new Error('MCP snapshot failed');
    expect(snapshot.value).not.toHaveProperty('packPreferences');
  });
  test.each([
    { source: 'mcp', role: 'neo' },
    { source: 'mcp', role: 'direct_task_worker' },
    { source: 'internal' },
    { source: 'rpc', principal: 'remote' },
  ] as OperationCaller[])(
    'caller policy refuses agent/nonhuman writes without changing saved settings: %j',
    async (caller) => {
      await invoke('pack.preferences.set', setting);
      expect(
        await invoke('pack.preferences.set', { ...setting, value: 'ci_only' }, caller)
      ).toMatchObject({ kind: 'failed', code: 'forbidden' });
      expect(await invoke('pack.preferences.get', setting)).toMatchObject({
        value: { preference: { value: 'review_bot' } },
      });
    }
  );
  test.each([
    { value: 'invented' },
    { key: 'reviewBot', value: '-bad' },
    { key: 'reviewBot', value: 'bad--login' },
    { key: 'humanSignoff', value: 'docs/**' },
    { key: 'unknown' },
    { key: '__proto__', scope: { kind: 'global', key: '' } },
    { key: 'constructor', scope: { kind: 'global', key: '' } },
    { pack: 'unknown' },
    { scope: { kind: 'project', key: 'synthetic' } },
  ])('refuses invalid declaration/type/scope without storing anything: %j', async (change) => {
    expect(await invoke('pack.preferences.set', { ...setting, ...change })).toMatchObject({
      value: { ok: false },
    });
    expect(await invoke('pack.preferences.list', {})).toMatchObject({
      value: { preferences: [watch] },
    });
  });
  test('repo get falls back to a pack global setting, never a default', async () => {
    expect(await invoke('pack.preferences.get', setting)).toMatchObject({
      value: { preference: null },
    });
    expect(
      await invoke('pack.preferences.set', {
        ...setting,
        scope: { kind: 'global', key: '' },
        value: 'human',
      })
    ).toMatchObject({ value: { ok: true } });
    expect(await invoke('pack.preferences.get', setting)).toMatchObject({
      value: { preference: { value: 'human', scope: { kind: 'global', key: '' } } },
    });
  });
});

test('validates every declared type and keeps false, zero, empty globs and logins intact', async () => {
  service.filePacks = [
    {
      id: 'synthetic',
      describe: 'Synthetic',
      instructions: () => null,
      preferences: {
        flag: {
          scope: 'project',
          type: { kind: 'boolean' },
          default: true,
          ask: 'Flag?',
          label: { en: 'Flag', 'zh-Hans': '标志' },
          valueLabels: {
            true: { en: 'Yes', 'zh-Hans': '是' },
            false: { en: 'No', 'zh-Hans': '否' },
          },
        },
        count: {
          label: { en: 'Count', 'zh-Hans': '数量' },
          valueLabels: {},
          scope: 'project',
          type: { kind: 'number', min: 0, max: 2 },
          default: 1,
          ask: 'Count?',
        },
      },
    },
  ];
  for (const [pack, key, value, valid] of [
    ['synthetic', 'flag', false, true],
    ['synthetic', 'flag', 'false', false],
    ['synthetic', 'count', 0, true],
    ['synthetic', 'count', -1, false],
    ['synthetic', 'count', 3, false],
    ['synthetic', 'count', Infinity, false],
    ['coding', 'mergeBy', 'owner', true],
    ['coding', 'mergeBy', 'daemon', true],
    ['coding', 'mergeBy', 'automatic', false],
    ['coding', 'reviewBot', 'hyperneo-ai-test', true],
    ['coding', 'reviewBot', 'a'.repeat(40), false],
    ['coding', 'humanSignoff', [], true],
    ['coding', 'humanSignoff', ['docs/**', 'label:needs-human'], true],
  ] as const) {
    const input = {
      pack,
      key,
      value,
      scope: { kind: pack === 'synthetic' ? 'project' : 'repo', key: 'synthetic' },
    };
    expect(await invoke('pack.preferences.set', input)).toMatchObject({ value: { ok: valid } });
    if (valid)
      expect(await invoke('pack.preferences.get', input)).toMatchObject({
        value: { preference: { value } },
      });
  }
  expect(await invoke('pack.preferences.list', { pack: 'unknown' })).toMatchObject({
    value: { preferences: [] },
  });
});
