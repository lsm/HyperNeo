import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { CallContext } from '@hyperneo/shared';
import { MessageHub, type Session } from '@hyperneo/shared';
import { z } from 'zod';
import { AgentSession } from '../../../../src/lib/agent/agent-session';
import {
  createOperationRegistry,
  defineOperation,
  type OperationCaller,
  type OperationRegistry,
} from '../../../../src/lib/operations/registry';
import { createDiscoveryOperations } from '../../../../src/lib/operations/discovery';
import { createOperationRpcHandler } from '../../../../src/lib/operations/rpc-adapter';
import { SessionManager } from '../../../../src/lib/session/session-manager';
import type { Database } from '../../../../src/storage/database';
import { SpaceRepository } from '../../../../../space/src/storage/space-repository';
import { SpaceTaskRepository } from '../../../../../space/src/storage/space-task-repository';
import { readTaskCore } from '../../../../../space/src/storage/task-reader';
import {
  createTestDb,
  createTestInternalEventBus,
  createTestSession,
} from '../../../helpers/database';
import { operationInvoke, operationInvokeTool } from '../../../helpers/operation-mcp';
import { contributeDefaultOperations } from '../../../../src/lib/operations/database-catalog';
import { createSpaceDefaultOperations } from '../../../../../space/src/tasks/catalog-operations';

contributeDefaultOperations('space', createSpaceDefaultOperations);

function residentToolNames(server: { instance: unknown }): string[] {
  return Object.keys((server.instance as { _registeredTools: object })._registeredTools);
}

describe('session operation MCP attachment', () => {
  let db: Database;
  let hub: MessageHub;
  let sessions: AgentSession[];

  beforeEach(async () => {
    db = await createTestDb();
    hub = new MessageHub();
    sessions = [];
  });

  afterEach(async () => {
    await Promise.all(sessions.map((session) => session.cleanup()));
    hub.cleanup();
    db.close();
  });

  async function restore(id: string) {
    const session = AgentSession.restore(
      id,
      db,
      hub,
      await createTestInternalEventBus(),
      async () => null,
      undefined,
      undefined,
      { autoReplayPendingMessages: false }
    );
    if (!session) throw new Error('Session restore failed');
    sessions.push(session);
    return session;
  }

  test('only the Neo caller role receives resident tools, regardless of session name or model', async () => {
    const registry = createOperationRegistry([
      defineOperation({
        name: 'neo.snapshot',
        description: 'Read a snapshot',
        inputSchema: z.object({ projectId: z.string().optional() }),
        resultSchema: z.unknown(),
        execute: async () => null,
      }),
    ]);
    for (const [index, role] of (
      [
        undefined,
        'neo',
        'workflow_worker',
        'direct_task_worker',
        'long_term_agent',
        'universal_read',
      ] as const
    ).entries()) {
      const record = createTestSession(`inbox-${index}`);
      record.title = 'Neo';
      await db.createSession(record);
      const session = await restore(record.id);
      session.setOperationRegistryProvider(() => registry);
      session.setCallerScopeResolver(() => ({ role }));
      for (const origin of [undefined, () => ({ messageId: 'input' })]) {
        const server = await session.getOperationMcpServer(origin);
        const description = operationInvokeTool(server).description;
        if (role === 'neo') {
          expect(residentToolNames(server)).toContain('neo_todo');
          expect(residentToolNames(server)).toHaveLength(8);
          expect(description).toContain('operations.describe');
        } else {
          expect(residentToolNames(server)).toEqual(['invoke']);
          expect(description).toBe(
            'Invoke {name,input}. operations.list discovers others; operations.describe {name} returns full schemas. message.send acceptance means durable mailbox persistence, not an agent reply.'
          );
        }
      }
    }
  });

  test('scoped operation callers receive all consumed human input IDs without caching the scope', async () => {
    let seen: Pick<OperationCaller, 'consumedInputId' | 'consumedInputIds'> = {};
    const registry = createOperationRegistry([
      defineOperation({
        name: 'neo.probeInputs',
        description: 'Probe human inputs',
        inputSchema: z.object({}),
        resultSchema: z.unknown(),
        execute: async (_input, caller) => {
          seen = {
            consumedInputId: caller.consumedInputId,
            consumedInputIds: caller.consumedInputIds,
          };
          return null;
        },
      }),
    ]);
    await db.createSession(createTestSession('neo:inputs'));
    const session = await restore('neo:inputs');
    session.setCallerScopeResolver(() => ({ role: 'neo', sessionId: 'neo:inputs' }));
    session.setOperationRegistryProvider(() => registry);
    const ids = ['human-1', 'human-2'];
    const scoped = await session.getOperationMcpServer(
      () => ({ messageId: 'human-1' }),
      undefined,
      () => ids
    );
    expect(scoped).not.toBe(await session.getOperationMcpServer());
    const result = await operationInvoke(scoped)({ name: 'neo.probeInputs', input: {} }, {});
    expect(result.isError).not.toBe(true);
    expect(seen).toEqual({ consumedInputId: 'human-1', consumedInputIds: ids });
  });

  test('a worker sees direct reporting and discovery alongside invoke', async () => {
    const record = createTestSession('todo-worker');
    record.config.toolProfile = 'worker';
    await db.createSession(record);
    const session = await restore(record.id);
    expect(residentToolNames(await session.getOperationMcpServer()).sort()).toEqual([
      'ask_permission',
      'invoke',
      'operations_describe',
      'operations_list',
      'report',
    ]);
  });

  test('refreshes cached resident tools when the resolved caller role changes', async () => {
    const record = createTestSession('changing-role');
    await db.createSession(record);
    const session = await restore(record.id);
    session.setOperationRegistryProvider(() =>
      createOperationRegistry([
        defineOperation({
          name: 'neo.snapshot',
          description: 'Read a snapshot',
          inputSchema: z.object({}),
          resultSchema: z.unknown(),
          execute: async () => null,
        }),
      ])
    );
    const initial = operationInvokeTool(await session.getOperationMcpServer()).description;
    expect(residentToolNames(await session.getOperationMcpServer())).toEqual(['invoke']);
    session.setCallerScopeResolver(() => ({ role: 'neo' }));
    expect(residentToolNames(await session.getOperationMcpServer())).toContain('neo_todo');
    let role: 'neo' | undefined;
    session.setCallerScopeResolver(() => ({ role }));
    expect(operationInvokeTool(await session.getOperationMcpServer()).description).toBe(initial);
    role = 'neo';
    expect(residentToolNames(await session.getOperationMcpServer())).toContain('neo_todo');
    role = undefined;
    expect(operationInvokeTool(await session.getOperationMcpServer()).description).toBe(initial);
  });

  test('manager provider adoption reaches cached, restored, new and registered session servers', async () => {
    const manager = new SessionManager(
      db,
      hub,
      { getCurrentApiKey: async () => null } as ConstructorParameters<typeof SessionManager>[2],
      {} as ConstructorParameters<typeof SessionManager>[3],
      await createTestInternalEventBus(),
      { defaultModel: 'claude-sonnet-4-20250514', disableWorktrees: true },
      db.getJobQueueRepo(),
      {} as ConstructorParameters<typeof SessionManager>[7]
    );
    const catalog = (name: string) =>
      createOperationRegistry([
        defineOperation({
          name,
          description: name,
          inputSchema: z.unknown(),
          resultSchema: z.unknown(),
          execute: async (_input, caller) => caller,
        }),
      ]);
    try {
      await db.createSession(createTestSession('existing'));
      const existing = await restore('existing');
      const cachedServer = await existing.getOperationMcpServer();
      manager.registerSession(existing);
      const defaultRegistry = manager.getOperationRegistry();
      expect(manager.getOperationRegistry()).toBe(defaultRegistry);
      const lookup = spyOn(defaultRegistry, 'get');
      const rpc = createOperationRpcHandler(
        () => manager.getOperationRegistry(),
        () => ({})
      );
      const input = { name: 'task.get', input: { taskId: 'missing' } };
      const context = {
        messageId: 'id',
        sessionId: 'global',
        method: 'operation.invoke',
        timestamp: 'now',
      } as CallContext;
      expect(await rpc(input, context)).toBeNull();
      expect(await operationInvoke(cachedServer)(input, {})).toMatchObject({
        content: [{ text: 'null' }],
      });
      expect(lookup).toHaveBeenCalledTimes(2);
      lookup.mockRestore();
      manager.setDefaultOperationRegistryProvider(() => catalog('configured'));
      expect(await rpc({ name: 'configured' }, context)).toMatchObject({ source: 'rpc' });
      expect((await operationInvoke(cachedServer)({ name: 'configured' }, {})).isError).not.toBe(
        true
      );
      await db.createSession(createTestSession('initial-load'));
      const initialLoad = manager.getSessionAsync('initial-load');
      expect(manager.getCachedSession('initial-load')).toBeNull();
      manager.setOperationRegistryProvider(() => catalog('first'));
      const initiallyLoaded = (await initialLoad)!;
      expect(
        (
          await operationInvoke(await initiallyLoaded.getOperationMcpServer())(
            { name: 'first' },
            {}
          )
        ).isError
      ).not.toBe(true);
      expect(await existing.getOperationMcpServer()).toBe(cachedServer);
      expect(await operationInvoke(cachedServer)({ name: 'first' }, {})).toMatchObject({
        content: [
          {
            text: JSON.stringify({ sessionId: 'existing', role: 'universal_read', source: 'mcp' }),
          },
        ],
      });
      await db.createSession(createTestSession('resumed'));
      const resumed = manager.getSession('resumed')!;
      const createdId = await manager.createSession({ title: 'New provider session' });
      const created = manager.getSession(createdId)!;
      await db.createSession({ ...createTestSession('workflow'), type: 'worker' });
      const workflow = await restore('workflow');
      const workflowServer = await workflow.getOperationMcpServer();
      manager.registerSession(workflow);
      for (const session of [resumed, created, workflow]) {
        expect(
          (await operationInvoke(await session.getOperationMcpServer())({ name: 'first' }, {}))
            .isError
        ).not.toBe(true);
      }
      await db.createSession(createTestSession('replacement-load'));
      const replacementLoad = manager.getSessionAsync('replacement-load');
      expect(manager.getCachedSession('replacement-load')).toBeNull();
      manager.setOperationRegistryProvider(() => catalog('second'));
      const replacedWhileLoading = (await replacementLoad)!;
      for (const session of [
        existing,
        resumed,
        created,
        workflow,
        initiallyLoaded,
        replacedWhileLoading,
      ]) {
        const handler = operationInvoke(await session.getOperationMcpServer());
        expect((await handler({ name: 'second' }, {})).isError).not.toBe(true);
        expect((await handler({ name: 'first' }, {})).isError).toBe(true);
      }
      expect(await workflow.getOperationMcpServer()).toBe(workflowServer);
    } finally {
      await manager.cleanup();
      sessions = [];
    }
  });

  test('ordinary chat sessions create independent tasks through the shared MCP operation', async () => {
    await db.createSession(createTestSession('creator'));
    const session = await restore('creator');
    const result = await operationInvoke(await session.getOperationMcpServer())(
      { name: 'task.create', input: { title: 'Work' } },
      {}
    );
    expect(result.isError).not.toBe(true);
    const content = result.content[0];
    if (content.type !== 'text') throw new Error('Expected task JSON');
    const task = JSON.parse(content.text);
    expect(task).toMatchObject({ title: 'Work', status: 'open' });
    expect(readTaskCore(db.getDatabase(), task.id)).toEqual(task);
    const listed = await operationInvoke(await session.getOperationMcpServer())(
      { name: 'task.list' },
      {}
    );
    expect(listed.isError).not.toBe(true);
    const page = listed.content[0];
    if (page.type !== 'text') throw new Error('Expected task page JSON');
    expect(JSON.parse(page.text)).toEqual({
      tasks: [task],
      total: 1,
      nextCursor: null,
      scope: { standalone: true },
    });
    const updated = await operationInvoke(await session.getOperationMcpServer())(
      {
        name: 'task.update',
        input: { taskId: task.id, description: 'Next steps', priority: 'high' },
      },
      {}
    );
    expect(updated.isError).not.toBe(true);
    const edited = updated.content[0];
    if (edited.type !== 'text') throw new Error('Expected updated task JSON');
    expect(JSON.parse(edited.text)).toEqual({
      ...task,
      description: 'Next steps',
      priority: 'high',
      updatedAt: expect.any(Number),
    });
    expect(readTaskCore(db.getDatabase(), task.id)).toEqual(JSON.parse(edited.text));
    const dependency = await operationInvoke(await session.getOperationMcpServer())(
      { name: 'task.create', input: { title: 'Prerequisite' } },
      {}
    );
    const dependencyContent = dependency.content[0];
    if (dependencyContent.type !== 'text') throw new Error('Expected dependency task JSON');
    const prerequisite = JSON.parse(dependencyContent.text);
    const linked = await operationInvoke(await session.getOperationMcpServer())(
      { name: 'task.update', input: { taskId: task.id, dependsOn: [prerequisite.id] } },
      {}
    );
    expect(linked.isError).not.toBe(true);
    const linkedContent = linked.content[0];
    if (linkedContent.type !== 'text') throw new Error('Expected linked task JSON');
    expect(JSON.parse(linkedContent.text)).toMatchObject({
      id: task.id,
      dependsOn: [prerequisite.id],
    });
    expect(readTaskCore(db.getDatabase(), task.id)?.dependsOn).toEqual([prerequisite.id]);
    const transitioned = await operationInvoke(await session.getOperationMcpServer())(
      { name: 'task.transition', input: { taskId: task.id, status: 'done', result: 'Finished' } },
      {}
    );
    expect(transitioned.isError).not.toBe(true);
    const completed = transitioned.content[0];
    if (completed.type !== 'text') throw new Error('Expected completed task JSON');
    expect(JSON.parse(completed.text)).toMatchObject({
      id: task.id,
      status: 'done',
      result: 'Finished',
    });
    expect(readTaskCore(db.getDatabase(), task.id)).toEqual(JSON.parse(completed.text));
    const reopened = await operationInvoke(await session.getOperationMcpServer())(
      { name: 'task.transition', input: { taskId: task.id, status: 'open' } },
      {}
    );
    const reopenedContent = reopened.content[0];
    if (reopenedContent.type !== 'text') throw new Error('Expected reopened task JSON');
    expect(JSON.parse(reopenedContent.text)).toMatchObject({
      status: 'open',
      completedAt: null,
      startedAt: null,
      result: null,
    });

    expect(
      db
        .getDatabase()
        .prepare('SELECT space_id, task_number, created_by_session FROM space_tasks WHERE id = ?')
        .get(task.id)
    ).toEqual({ space_id: null, task_number: null, created_by_session: 'creator' });
  });

  test('ordinary fallback sessions discover task reads without exposing Space-owned rows', async () => {
    await db.createSession(createTestSession('reader'));
    const session = await restore('reader');
    const space = new SpaceRepository(db.getDatabase()).createSpace({
      workspacePath: '/workspace/test',
      slug: 'test',
      name: 'Test',
    });
    const tasks = new SpaceTaskRepository(db.getDatabase());
    const stored = tasks.createTask({ spaceId: space.id, title: 'Read me', description: '' });
    const invoke = operationInvoke(await session.getOperationMcpServer());
    const result = await invoke({ name: 'task.get', input: { taskId: stored.id } });
    expect(result.isError).not.toBe(true);
    const content = result.content[0];
    if (content.type !== 'text') throw new Error('Expected task JSON');
    expect(JSON.parse(content.text)).toBeNull();
    expect(tasks.getTask(stored.id)).toEqual(stored);
    const discovery = await invoke({ name: 'operations.list' });
    const listed = discovery.content[0];
    if (listed.type !== 'text') throw new Error('Expected catalog JSON');
    expect(JSON.parse(listed.text)).toContainEqual(expect.objectContaining({ name: 'task.get' }));
  });

  test.each([
    ['worker', ['message.send', 'note.read']],
    [undefined, ['message.send', 'neo.restart', 'note.read', 'pack.preferences.set', 'work.start']],
  ] as const)(
    'a %s session lists only the operations its tool profile advertises, and may still call the rest',
    async (toolProfile, listed) => {
      const base = createTestSession('profiled');
      await db.createSession({
        ...base,
        config: { ...base.config, ...(toolProfile ? { toolProfile } : {}) },
      });
      const session = await restore('profiled');
      const stub = (name: string) =>
        defineOperation({
          name,
          description: name,
          inputSchema: z.object({}),
          resultSchema: z.string(),
          execute: async () => 'ran',
        });
      const registry: OperationRegistry = createOperationRegistry([
        ...['message.send', 'neo.restart', 'note.read', 'pack.preferences.set', 'work.start'].map(
          stub
        ),
        ...createDiscoveryOperations(() => registry),
      ]);
      session.setOperationRegistryProvider(() => registry);
      const invoke = operationInvoke(await session.getOperationMcpServer());
      const discovery = await invoke({ name: 'operations.list' });
      const content = discovery.content[0];
      if (content.type !== 'text') throw new Error('Expected catalog JSON');
      expect(
        JSON.parse(content.text)
          .map((entry: { name: string }) => entry.name)
          .filter((name: string) => !name.startsWith('operations.'))
          .sort()
      ).toEqual(listed);
      const full = (await invoke({ name: 'operations.list', input: { all: true } })).content[0];
      if (full.type !== 'text') throw new Error('Expected catalog JSON');
      expect(
        JSON.parse(full.text)
          .map((entry: { name: string }) => entry.name)
          .filter((name: string) => !name.startsWith('operations.'))
          .sort()
      ).toEqual(listed);
      expect(JSON.stringify((await invoke({ name: 'work.start', input: {} })).content)).toContain(
        'ran'
      );
    }
  );

  test.each([undefined, 'lobby', 'worker', 'space_chat', 'worker'] as const)(
    'exposes canonical send for restored session type %s',
    async (type) => {
      const source: Session = { ...createTestSession('sender'), type };
      await db.createSession(source);
      await db.createSession(createTestSession('destination'));
      const session = await restore(source.id);
      const operationServer = await session.getOperationMcpServer();
      expect(await session.optionsBuilder.getEffectiveMcpServers()).toHaveProperty(
        'hyperneo-operations',
        operationServer
      );
      const result = await operationInvoke(operationServer)(
        {
          name: 'message.send',
          input: {
            sessionId: 'destination',
            message: { type: 'user', message: { content: 'hello' }, parent_tool_use_id: null },
          },
        },
        {}
      );
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain('accepted');
      const jobs = db.getJobQueueRepo().listJobs({ queue: 'mailbox' });
      expect(jobs).toHaveLength(1);
      expect(jobs[0].payload).toMatchObject({
        to: { kind: 'session', sessionId: 'destination' },
        origin: 'session:sender',
      });
      expect(db.getSession(source.id)?.config.mcpServers).toBeUndefined();
    }
  );

  test('rejects MCP attempts to claim human input provenance before persistence', async () => {
    await db.createSession(createTestSession('sender'));
    const session = await restore('sender');
    const result = await operationInvoke(await session.getOperationMcpServer())(
      {
        name: 'message.send',
        input: {
          sessionId: 'destination',
          message: {
            type: 'user',
            message: { content: 'hello' },
            parent_tool_use_id: null,
            inputKind: 'human',
          },
        },
      },
      {}
    );
    expect(JSON.stringify(result.content)).toContain('rejected');
    expect(db.getJobQueueRepo().listJobs({ queue: 'mailbox' })).toEqual([]);
  });

  test('retains the operation server across runtime MCP changes without persisting it', async () => {
    await db.createSession(createTestSession('sender'));
    const session = await restore('sender');
    const operationServer = await session.getOperationMcpServer();
    const peer = { command: 'peer-server' };
    session.mergeRuntimeMcpServers({ peer });
    expect(await session.optionsBuilder.getEffectiveMcpServers()).toMatchObject({
      peer,
      'hyperneo-operations': operationServer,
    });
    session.replaceAllRuntimeMcpServers({});
    expect(await session.optionsBuilder.getEffectiveMcpServers()).toEqual({
      'hyperneo-operations': operationServer,
    });
    expect(session.getSessionData().config.mcpServers).toEqual({});
    expect(db.getSession('sender')?.config.mcpServers).toBeUndefined();
    const restored = await restore('sender');
    expect(await restored.getOperationMcpServer()).not.toBe(operationServer);
  });
});
