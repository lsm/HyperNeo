import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { z } from 'zod';
import { neoToolDescription } from '@hyperneo/prompts';

import type { MessageHub } from '@hyperneo/shared';
import type { NeoAsk } from '@hyperneo/shared/types/neo-snapshot';
import type { Database as SQLite } from '../../../../src/storage/sqlite-compat.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';
import type { Database } from '../../../../src/storage/database.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import type { CreateSessionParams } from '../../../../src/lib/session/session-lifecycle.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import { createNeoOperations } from '../../helpers/neo-service.ts';
import { neoCloneParent, neoCoordinatorBinding } from '../../../../src/lib/neo/session-policy.ts';
import { neoFolderPath } from '../../../../src/lib/neo/folder.ts';
import {
  createOperationRegistry,
  defineOperation,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { invokeOperation, isOperationAdmitted } from '../../../../src/lib/operations/invoke.ts';
import { listOperationSummaries } from '../../../../src/lib/operations/discovery.ts';
import { QueryAttemptRegistry } from '../../../../src/lib/agent/query-attempt-token.ts';
import { createOperationMcpHandler } from '../../../../src/lib/operations/mcp-adapter.ts';

const human: OperationCaller = { source: 'rpc', principal: 'local' };
const project = {
  id: 'book-club',
  title: 'Book club',
  summary: 'Sunday afternoons',
  context: 'Six people, free venue',
  expectedRevision: 0,
};

describe('Neo MVP', () => {
  let sqlite: SQLite;
  let real: Database;
  let service: ReturnType<typeof createNeoService>;
  let db: Database;
  let sessions: SessionManager;
  let events: InternalEventBus<DaemonInternalEventMap>;
  let created: CreateSessionParams[];
  let active: Set<string>;
  let jobs: { payload: Record<string, unknown> }[];
  let terminal: boolean;
  let terminalSessions: Set<string> | null;
  let failed: string | null;
  let delivered: Set<string>;
  let interrupt: ReturnType<typeof mock>;
  let published: unknown[];

  beforeEach(async () => {
    real = await createTestDb();
    sqlite = real.getDatabase();
    await real.createSession(createTestSession('ordinary'));
    created = [];
    active = new Set();
    jobs = [];
    terminal = false;
    terminalSessions = null;
    failed = null;
    delivered = new Set();
    interrupt = mock(async () => {});
    published = [];
    const queue = {
      listActiveByPayload: (_queue: string, match: Record<string, unknown>) =>
        jobs.filter(
          ({ payload }) =>
            (payload.to as { sessionId: string }).sessionId === match['to.sessionId'] &&
            payload.messageUuid === match.messageUuid
        ),
      enqueueUniquePending: (job: { payload: Record<string, unknown> }) => {
        jobs.push(job);
        return { id: String(jobs.length) };
      },
    };
    db = {
      gateway: real.gateway,
      getDatabase: () => sqlite,
      getGlobalSettings: () => real.getGlobalSettings(),
      getSession: (id: string) => (active.has(id) ? { id } : null),
      getJobQueueRepo: () => queue,
      skills: { findAll: () => [] },
      getSDKMessageRepo: () => ({
        getStoredPromptsByUuid: () => [{ type: 'user', inputKind: 'human' }],
        listQueuedInputs: () => [],
        lastConsumedInputSeq: () => null,
        findMessageIdByUuid: (id: string, uuid: string) =>
          delivered.has(`${id}:${uuid}`) ? uuid : null,
        hasTerminalResultAfter: (id: string) => terminalSessions?.has(id) ?? terminal,
        getErrorTerminalResultSubtypeAfter: (id: string) =>
          terminalSessions && !terminalSessions.has(id) ? null : failed,
        getTurnErrorResultSubtype: (id: string) =>
          terminalSessions && !terminalSessions.has(id) ? null : failed,
      }),
    } as unknown as Database;
    sessions = {
      getOperationRegistry: () => createOperationRegistry([]),
      createSession: async (params: CreateSessionParams) => {
        created.push(params);
        active.add(params.sessionId!);
        return params.sessionId;
      },
      getSessionAsync: async () => ({ handleInterrupt: interrupt }),
    } as unknown as SessionManager;
    events = new InternalEventBus<DaemonInternalEventMap>();
    service = createNeoService(
      db,
      sessions,
      { event: mock(() => {}) } as unknown as MessageHub,
      events,
      (updated) => published.push(updated)
    );
  });
  afterEach(() => {
    service.dispose();
    sqlite.close();
  });

  async function invoke(name: string, input: unknown = {}, caller = human) {
    return invokeOperation(
      createOperationRegistry(createNeoOperations(service)),
      name,
      input,
      caller
    );
  }
  function holderInput(sessionId: string): OperationCaller {
    return {
      source: 'mcp',
      role: 'neo',
      sessionId,
    };
  }
  test('publication session lookup resolves exact adapter ids and withholds Desktop links', async () => {
    sessions.getOperationRegistry = () =>
      createOperationRegistry([
        defineOperation({
          name: 'work.status',
          description: 'Synthetic native session',
          inputSchema: z.unknown(),
          resultSchema: z.unknown(),
          execute: ({ ref }: { ref: { adapter: string; id: string } }) => ({
            ok: true,
            value: {
              ref,
              title: 'Exact session',
              place: { machine: 'synthetic', name: 'Synthetic' },
              status: 'running',
              lastActivityAt: 1,
              ...(ref.adapter === 'codex-desktop'
                ? { link: `codex://threads/${ref.id}` }
                : {
                    link: `claude://claude.ai/epitaxy/${ref.id}`,
                    remoteControl: 'on',
                    remoteLink: 'https://claude.ai/code/session_Retained',
                  }),
            },
          }),
        }),
      ]);
    for (const [adapter, id, link] of [
      ['codex-desktop', 'thread', 'codex://threads/thread'],
      ['claude-desktop', 'session', null],
    ]) {
      const result = await invoke('neo.session.link', { session: `${adapter}:${id}` });
      expect(result).toMatchObject({
        kind: 'completed',
        value: {
          id,
          adapter,
          name: 'Exact session',
          link,
          ...(adapter === 'claude-desktop' ? { remoteControl: 'on' } : {}),
        },
      });
    }
    for (const [address, sameMachine] of [
      ['127.0.0.1', true],
      ['203.0.113.7', undefined],
      [undefined, undefined],
    ] as const) {
      const viewed = await invoke(
        'neo.session.link',
        { session: 'claude-desktop:session' },
        { ...human, device: { deviceId: 'viewer', kind: 'human', address } }
      );
      expect((viewed as { value: { sameMachine?: true } }).value.sameMachine).toBe(sameMachine);
    }
    expect(
      await invoke(
        'neo.session.link',
        { session: 'codex-desktop:thread' },
        { source: 'mcp', sessionId: 'ordinary', role: 'worker' }
      )
    ).toMatchObject({ kind: 'completed', value: { ok: false } });
  });

  test('publication Open includes local Neo and Space sessions outside the worker inventory', async () => {
    const original = db.getSession.bind(db);
    db.getSession = (id: string) =>
      id === 'neo:published' || id === 'space-session'
        ? {
            ...createTestSession(id),
            title: 'Published local session',
            type: id.startsWith('neo:') ? 'general' : 'space_task_agent',
          }
        : original(id);
    for (const session of ['neo:published', 'space-session']) {
      expect(await invoke('neo.session.link', { session })).toMatchObject({
        kind: 'completed',
        value: {
          id: session,
          adapter: 'hyperneo',
          name: 'Published local session',
          link: `/session/${session}`,
        },
      });
    }
    expect(await invoke('neo.session.link', { session: 'missing' })).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: 'session_unavailable' },
    });
  });

  test('opening is idempotent, independent of project creation and creates ordinary sessions with a Neo prompt', async () => {
    const ids = await Promise.all([service.open(), service.open(), service.open()]);
    expect(new Set(ids).size).toBe(1);
    expect(created).toHaveLength(1);
    expect(created[0].config).toMatchObject({
      systemPrompt: expect.stringContaining('You are Neo'),
    });
    expect(created[0]).toMatchObject({ workspacePath: neoFolderPath(), detectGit: false });
    expect(service.repo.listProjects()).toEqual([]);
    expect(await service.open()).toBe(ids[0]);
    expect(neoCoordinatorBinding(db, ids[0])?.kind).toBe('neo');
    expect(neoCoordinatorBinding(db, 'ordinary')).toBeNull();
  });

  test('a daemon clone of Neo acts as Neo; other children and clones of other sessions do not', async () => {
    const neo = await service.open();
    const child = (id: string, parent: string) =>
      sqlite.prepare('UPDATE sessions SET parent_id = ? WHERE id = ?').run(parent, id);
    for (const id of ['neo:clone:one', 'neo:clone:other', 'plain-child'])
      await real.createSession(createTestSession(id));
    child('neo:clone:one', neo);
    child('neo:clone:other', 'ordinary');
    child('plain-child', neo);
    expect(neoCloneParent(real, 'neo:clone:one')).toBe(neo);
    expect(neoCloneParent(real, 'neo:clone:other')).toBeNull();
    expect(neoCloneParent(real, 'plain-child')).toBeNull();
    expect(neoCloneParent(real, neo)).toBeNull();
    await real.updateSession('neo:clone:one', { status: 'ended' });
    expect(neoCloneParent(real, 'neo:clone:one')).toBeNull();
  });

  test('real operation pipeline saves with revision protection and reuses durable contexts', async () => {
    service.repo.saveProject(project, 0);
    expect(await invoke('neo.project.save', { ...project, expectedRevision: 1 })).toMatchObject({
      kind: 'completed',
      value: { ok: true, project: { revision: 2 } },
    });
    expect(
      await invoke('neo.project.save', { ...project, expectedRevision: 1, context: 'Lost update' })
    ).toMatchObject({
      kind: 'completed',
      value: { ok: false },
    });
    const id = await service.open();
    expect(await service.open()).toBe(id);
    expect(created[0].config).toMatchObject({
      systemPrompt: expect.stringContaining('You are Neo'),
    });
    expect(await invoke('neo.snapshot')).toMatchObject({
      value: { projects: [{ context: project.context }] },
    });
    const root = await service.open();
    expect(
      await invoke('neo.snapshot', {}, { source: 'mcp', role: 'neo', sessionId: root })
    ).toMatchObject({ value: { projects: [{ context: '' }] } });
  });

  test('concurrent queue replies publish once per todo in the owning conversation', async () => {
    const sessionId = await service.open();
    const ask = service.todos.openMatter({
      id: 'queue',
      title: 'Desktop',
      request: 'Read the page',
      sessionId,
      projectId: null,
      originMessageId: 'request',
      createdAt: 1,
    });
    for (const count of [1, 4]) {
      const id = `read-${count}`;
      service.todos.addTodo(
        id,
        ask.id,
        {
          title: id,
          doneWhen: 'Read',
          check: null,
          instruction: null,
          named: null,
        },
        1
      );
      await Promise.all([service.desktopQueued(id, count), service.desktopQueued(id, count)]);
      await service.desktopQueued(id, 2);
    }
    const page = service.publications.list(sessionId.slice(4));
    expect(page?.map((item) => item.fullText)).toEqual([
      'One worker is already using the desktop. Yours will wait a little.',
      'Four workers are already using the desktop. Yours will wait a little.',
    ]);
    expect(page?.[0].askOrigin).toEqual({ sessionId, messageId: 'request' });
  });

  test('neo.todo.read returns the producesFollowUp marker through result validation', async () => {
    const root = await service.open();
    const ask = service.todos.openMatter({
      id: 'ask-follow-up',
      title: 'Cache plan',
      request: 'Plan the cache layer',
      sessionId: root,
      projectId: null,
      originMessageId: null,
      createdAt: 1,
    });
    service.todos.addTodo(
      'todo-follow-up',
      ask.id,
      {
        title: 'Write the plan',
        doneWhen: 'Written',
        check: null,
        instruction: null,
        named: null,
        producesFollowUp: true,
      },
      1
    );
    expect(
      await invoke('neo.todo.read', { todoId: 'todo-follow-up' }, holderInput(root))
    ).toMatchObject({ value: { ok: true, todo: { producesFollowUp: true } } });
  });

  test('a project snapshot lists the folders the project owns on every machine', async () => {
    service.repo.saveProject(project, 0);
    for (const alias of ['folder:laptop\u0000/w/app', 'folder:imac\u0000/x/app', 'git:root'])
      sqlite
        .prepare('INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, ?)')
        .run(alias, project.id);
    expect(await invoke('neo.snapshot')).toMatchObject({
      value: {
        projects: [
          {
            folders: [
              { machine: 'laptop', folder: '/w/app' },
              { machine: 'imac', folder: '/x/app' },
            ],
          },
        ],
      },
    });
  });

  test('standing rules start empty, the human adds them, and Neo cannot save them directly', async () => {
    expect(await invoke('neo.snapshot')).toMatchObject({ value: { standingRules: [] } });
    const root = await service.open();
    const rules = ['Ask before deleting anything.'];
    expect(await invoke('neo.rule.save', { add: rules })).toMatchObject({
      value: { ok: true, standingRules: rules },
    });
    expect(
      await invoke(
        'neo.rule.save',
        { remove: rules, from: 'anything' },
        { source: 'mcp', role: 'neo', sessionId: root }
      )
    ).toMatchObject({ value: { ok: false } });
    expect(await invoke('neo.snapshot')).toMatchObject({ value: { standingRules: rules } });
    expect(published).toEqual([expect.objectContaining({ neo: { standingRules: rules } })]);
    service.repo.saveProject({ id: 'book-club', title: 'Book club', summary: '', context: '' }, 0);
    const holder = await service.open();
    expect(
      await invoke(
        'neo.rule.save',
        { remove: rules },
        { source: 'mcp', role: 'neo', sessionId: holder }
      )
    ).toMatchObject({ value: { ok: false, reason: 'This action needs the user.' } });
    expect(db.getGlobalSettings().neo?.standingRules).toEqual(rules);
  });

  test('opening a missing project reports a domain rejection instead of an execution fault', async () => {
    expect(await invoke('neo.open', { projectId: 'gone' })).toMatchObject({
      value: { ok: false, reason: 'Project not found.' },
    });
    expect(created).toHaveLength(0);
  });

  test('opening replies before work discovery starts', async () => {
    const finds: unknown[] = [];
    const find = defineOperation({
      name: 'work.find',
      description: 'never settles',
      inputSchema: z.object({ limit: z.number() }),
      resultSchema: z.unknown(),
      execute: (input) => {
        finds.push(input);
        return new Promise<never>(() => {});
      },
    });
    (sessions as unknown as { getOperationRegistry: () => unknown }).getOperationRegistry = () =>
      createOperationRegistry([find]);
    const opened = (await invoke('neo.open')) as { value: { ok: boolean; sessionId: string } };
    expect(opened.value.ok).toBe(true);
    expect(created.map((params) => params.sessionId)).toEqual([opened.value.sessionId]);
    expect(finds).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finds).toEqual([{ limit: 50 }]);
  });

  test('opening includes projects saved before the conversation finishes opening', async () => {
    (sessions as unknown as { getOperationRegistry: () => unknown }).getOperationRegistry = () =>
      createOperationRegistry([]);
    const open = service.open.bind(service);
    service.open = async () => {
      const id = await open();
      service.repo.saveProject(project, 0);
      return id;
    };
    expect(await invoke('neo.open')).toMatchObject({
      value: { ok: true, projects: [{ id: project.id, title: project.title }] },
    });
  });

  test('open names the conversation and returns root for any project', async () => {
    service.repo.saveProject(project, 0);
    const root = await service.openDefault();
    expect(await invoke('neo.open', { projectId: project.id })).toMatchObject({
      value: { sessionId: root, conversationId: root.slice(4) },
    });
  });

  test('trusts bindings, not a claimed role; a project session reads another project', async () => {
    service.repo.saveProject(project, 0);
    service.repo.saveProject({ ...project, id: 'other', title: 'Other project' }, 0);
    const id = await service.open();
    const caller: OperationCaller = { source: 'mcp', role: 'neo', sessionId: id };
    const other = await invoke('neo.snapshot', { projectId: 'other' }, caller);
    expect(other).toMatchObject({ value: { ok: true } });
    expect(JSON.stringify(other)).toContain('Other project');
    expect(await invoke('neo.snapshot', {}, { ...caller, sessionId: 'impostor' })).toMatchObject({
      value: { ok: false },
    });
    expect(
      await invoke(
        'neo.matter.doneTodos',
        { matterId: 'missing' },
        { ...caller, sessionId: 'impostor' }
      )
    ).toMatchObject({ value: { ok: false, reason: 'This operation belongs to Neo.' } });
    expect(await invoke('neo.matter.doneTodos', { matterId: 'missing' }, caller)).toMatchObject({
      value: { ok: false, reason: 'not_found: no such ask.' },
    });
    expect(
      await invoke('neo.matter.read', { matterId: 'missing' }, { ...caller, sessionId: 'impostor' })
    ).toMatchObject({
      value: { ok: false, reason: 'This operation belongs to Neo.' },
    });
    expect(await invoke('neo.matter.read', { matterId: 'missing' }, caller)).toMatchObject({
      value: { ok: false, reason: 'not_found: no such ask.' },
    });
    expect(
      await invoke(
        'neo.todo.accounts',
        { since: 0, until: 1 },
        { ...caller, sessionId: 'impostor' }
      )
    ).toMatchObject({ value: { ok: false, reason: 'This operation belongs to Neo.' } });
    const definitions = createNeoOperations(service);
    expect(
      listOperationSummaries(createOperationRegistry(definitions), caller, true).map(
        (item) => item.name
      )
    ).toEqual([
      'neo.project.move',
      'neo.project.section',
      'neo.peer.accept',
      'neo.peer.invite',
      'neo.peer.list',
      'neo.peer.remove',
      'neo.peer.send',
      'voice.testSpeech',
      'neo.speech.say',
      'neo.project.forget',
      'neo.projects.reorganize',
      'neo.publication.publish',
      'neo.publication.read',
      'memory.save',
      'memory.search',
      'memory.read',
      'memory.delete',
      'neo.conversation.read',
      'neo.conversation.asks.read',
      'neo.conversation.image.read',
      'neo.plan.recheck',
      'neo.rule.ask',
      'neo.rule.applyAnswer',
      'pack.preferences.ask',
      'pack.preferences.applyAnswer',
      'pack.preferences.get',
      'pack.preferences.list',
      'neo.todo.add',
      'neo.todo.edit',
      'neo.todo.hold',
      'neo.todo.wait',
      'neo.todo.remove',
      'neo.todo.continue',
      'neo.todo.done',
      'neo.matter.search',
      'neo.matter.read',
      'neo.helper.report',
      'neo.todo.accounts',
      'neo.todo.read',
      'neo.matter.doneTodos',
      'neo.matter.propose',
      'neo.matter.outcome',
      'neo.matter.topic',
      'neo.matter.doneWhen',
      'neo.matter.settle',
      'neo.topic.merge',
      'neo.question.ask',
      'neo.question.retire',
      'neo.question.get',
      'neo.question.recordReply',
      'neo.open',
      'neo.rule.save',
      'neo.session.link',
      'neo.session.follow',
      'neo.session.mute',
      'neo.coding.merge.human',
      'neo.coding.merge.retry',
      'neo.coding.pr.file',
      'neo.coding.merge.prepare',
      'neo.coding.assign',
      'neo.coding.smoke',
      'neo.coding.result',
      'neo.model.rank',
      'neo.pack.read',
      'neo.matter.history',
      'neo.snapshot',
      'neo.todo.retarget',
      'neo.project.save',
    ]);
    const humanOperations = [
      'neo.front.set',
      'neo.message.send',
      'neo.draft.recover',
      'neo.preferences.set',
      'neo.question.answer',
      'neo.restart',
      'neo.session.track',
    ];
    const registry = createOperationRegistry(definitions);
    for (const name of humanOperations) {
      expect(await invokeOperation(registry, name, {}, caller)).toMatchObject({
        kind: 'failed',
        code: 'forbidden',
      });
    }
    expect(
      listOperationSummaries(registry, { source: 'rpc' }, true).map((item) => item.name)
    ).toEqual(expect.arrayContaining(humanOperations));
    expect(
      isOperationAdmitted(
        { ...definitions[0], name: 'session.create' },
        caller,
        service.enabledOperationPackIds()
      )
    ).toBe(true);
    expect(
      isOperationAdmitted(
        { ...definitions[0], name: 'session.create' },
        { source: 'mcp', role: 'universal_read' }
      )
    ).toBe(true);
    expect(service.repo.getProject('private')).toBeNull();
  });

  test('retarget shares tool instructions and validates the complete todo result', () => {
    const operation = createNeoOperations(service).find(
      (item) => item.name === 'neo.todo.retarget'
    )!;
    expect(operation.description).toBe(neoToolDescription('neo.todo.retarget'));
    service.todos.openMatter({
      id: 'retarget-schema',
      sessionId: 'ordinary',
      projectId: null,
      originMessageId: null,
      title: 'Move work',
      request: 'Move work',
      createdAt: 1,
    });
    const todo = service.todos.addTodo(
      'retarget-schema-todo',
      'retarget-schema',
      {
        title: 'Work',
        doneWhen: 'Done',
        instruction: 'Continue work',
        check: null,
        named: null,
      },
      1
    );
    expect(operation.resultSchema.safeParse({ ok: true, todo }).success).toBe(true);
    expect(operation.resultSchema.safeParse({ ok: true, todo: { id: todo.id } }).success).toBe(
      false
    );
    expect(operation.resultSchema.safeParse({ ok: false }).success).toBe(false);
    expect(
      operation.resultSchema.safeParse({ ok: false, reason: 'move_not_started' }).success
    ).toBe(true);
  });

  test('every Neo session may create a project and revise one at its current revision', async () => {
    const root = await service.open();
    const caller: OperationCaller = {
      source: 'mcp',
      role: 'neo',
      sessionId: root,
    };
    expect(await invoke('neo.project.save', project, caller)).toMatchObject({
      value: { ok: false, reason: expect.stringContaining('Omit id') },
    });
    const { id: _named, ...fresh } = project;
    const created = await invoke('neo.project.save', fresh, caller);
    expect(created).toMatchObject({ value: { ok: true, project: { revision: 1 } } });
    const id = (created as { value: { project: { id: string } } }).value.project.id;
    expect(id).not.toBe(project.id);
    const another = await invoke('neo.project.save', fresh, caller);
    expect(another).toMatchObject({ value: { ok: true } });
    expect((another as { value: { project: { id: string } } }).value.project.id).not.toBe(id);
    expect(service.repo.listProjects()).toHaveLength(2);
    const correction = { ...project, id, expectedRevision: 1, context: 'Host at my home' };
    expect(await invoke('neo.project.save', correction, caller)).toMatchObject({
      value: { ok: true, project: { context: correction.context, revision: 2 } },
    });
    const holder = await service.open();
    expect(
      await invoke('neo.project.save', { ...fresh, title: 'Another' }, holderInput(holder))
    ).toMatchObject({ value: { ok: true, project: { title: 'Another', revision: 1 } } });
    const moved = { ...correction, expectedRevision: 2, context: 'Host at the café' };
    expect(await invoke('neo.project.save', moved, holderInput(holder))).toMatchObject({
      value: { ok: true, project: { context: moved.context, revision: 3 } },
    });
    expect(
      await invoke('neo.project.save', { ...correction, expectedRevision: 3 }, human)
    ).toMatchObject({ value: { ok: true } });
  });
});
