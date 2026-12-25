import { createDaemonOperationCatalog } from '../../../../src/lib/operations/catalog.ts';
import { createTaskCatalogOperations } from '../../../../../space/src/tasks/catalog-operations.ts';
import { transitionStandaloneTask } from '../../../../../space/src/storage/transition-task';
import { createStandaloneTaskMetadataEditor } from '../../../../../space/src/tasks/metadata-standalone';
import { listTaskCores } from '../../../../../space/src/storage/list-tasks';
import { createStandaloneTask } from '../../../../../space/src/storage/create-task';
import type { TaskCore } from '@hyperneo/shared/types/task-core';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createSpaceTables } from '../../helpers/space-test-db';
import { SpaceRepository } from '../../../../../space/src/storage/space-repository';
import { SpaceTaskRepository } from '../../../../../space/src/storage/space-task-repository';
import { readTaskCore } from '../../../../../space/src/storage/task-reader';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { InProcessTransport, MessageHub } from '@hyperneo/shared';
import { setupOperationHandlers } from '../../../../src/lib/rpc-handlers/operation-handlers';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db';
import { fixtureChanges, runDbOpOn } from '../../helpers/run-db-op';

const message = { type: 'user', message: { content: 'hello' }, parent_tool_use_id: null };

describe('operation.invoke RPC registration', () => {
  let mailbox: MailboxTestDb;
  let taskDb: Database;
  let client: MessageHub;
  let server: MessageHub;
  let transports: [InProcessTransport, InProcessTransport];
  let unregister: () => void;
  beforeEach(async () => {
    mailbox = createMailboxTestDb();
    taskDb = new Database(':memory:');
    createSpaceTables(taskDb);
    client = new MessageHub();
    server = new MessageHub();
    transports = InProcessTransport.createPair();
    client.registerTransport(transports[0]);
    server.registerTransport(transports[1]);
    unregister = setupOperationHandlers(
      server,
      createDaemonOperationCatalog(
        mailbox.jobQueue,
        { sessionStatus: () => 'active' },
        createTaskCatalogOperations({ getDatabase: () => taskDb } as never, {
          readTask: (taskId) => readTaskCore(taskDb, taskId),
          createTask: (input, creatorSessionId) =>
            runDbOpOn(taskDb)(createStandaloneTask, { input, creatorSessionId }),
          listTasks: (input) => listTaskCores(taskDb, input),
          editTask: createStandaloneTaskMetadataEditor(taskDb, runDbOpOn(taskDb)),
          transitionTask: (input) => runDbOpOn(taskDb)(transitionStandaloneTask, input),
        })
      ),
      () => null
    );
    await Promise.all(transports.map((transport) => transport.initialize()));
  });
  afterEach(async () => {
    unregister();
    client.cleanup();
    server.cleanup();
    await Promise.all(transports.map((transport) => transport.close()));
    mailbox.close();
    taskDb.close();
  });

  test('responds with persisted acceptance over the actual hub protocol', async () => {
    const receipt = await client.request<{ kind: string; mailboxId: string; messageId: string }>(
      'operation.invoke',
      { name: 'message.send', input: { sessionId: 'destination', message } }
    );
    expect(receipt.kind).toBe('accepted');
    expect(mailbox.rows()).toHaveLength(1);
    const entry = JSON.parse(mailbox.rows()[0].payload);
    expect(entry.id).toBe(receipt.mailboxId);
    expect(entry.messageUuid).toBe(receipt.messageId);
    expect(entry.to).toEqual({ kind: 'session', sessionId: 'destination' });
    expect(entry.origin).toBe('chat');
    expect(mailbox.sdkRows()).toEqual([]);
  });

  test('discovers the runtime catalog and send schema without creating mailbox jobs', async () => {
    const listed = await client.request<{ name: string }[]>('operation.invoke', {
      name: 'operations.list',
    });
    expect(listed.map(({ name }) => name)).toEqual([
      'handoff.publish',
      'handoff.read',
      'message.send',
      'daemon.retryClaudeDownload',
      'daemon.attach',
      'daemon.probe',
      'daemon.list',
      'daemon.detach',
      'task.get',
      'task.create',
      'task.list',
      'task.update',
      'task.transition',
      'operations.list',
      'operations.describe',
    ]);
    const described = await client.request<{
      found: boolean;
      inputSchema: { properties: Record<string, unknown> };
      resultSchema: Record<string, unknown>;
    }>('operation.invoke', {
      name: 'operations.describe',
      input: { name: 'message.send' },
    });
    expect(described.found).toBe(true);
    expect(described.inputSchema.properties).toHaveProperty('sessionId');
    expect(described.inputSchema.properties).toHaveProperty('message');
    expect(JSON.stringify(described.resultSchema)).toContain('"accepted"');
    for (const name of ['operations.list', 'operations.describe']) {
      expect(
        await client.request('operation.invoke', {
          name: 'operations.describe',
          input: { name },
        })
      ).toMatchObject({ found: true, name });
    }
    expect(
      await client.request('operation.invoke', {
        name: 'operations.describe',
        input: { name: 'missing' },
      })
    ).toEqual({ found: false, name: 'missing' });
    expect(mailbox.rows()).toEqual([]);
  });

  test('reads and discovers core task data through the hub without changing Space storage', async () => {
    const space = new SpaceRepository(taskDb).createSpace({
      workspacePath: '/workspace/test',
      slug: 'test',
      name: 'Test',
    });
    const tasks = new SpaceTaskRepository(taskDb);
    const stored = tasks.createTask({ spaceId: space.id, title: 'Read me', description: '' });
    const result = await client.request('operation.invoke', {
      name: 'task.get',
      input: { taskId: stored.id },
    });
    expect(result).toEqual(readTaskCore(taskDb, stored.id));
    expect(result).not.toHaveProperty('spaceId');
    expect(tasks.getTask(stored.id)).toEqual(stored);
    expect(
      await client.request('operation.invoke', {
        name: 'task.get',
        input: { taskId: 'absent' },
      })
    ).toBeNull();
    expect(
      await client.request('operation.invoke', {
        name: 'operations.describe',
        input: { name: 'task.get' },
      })
    ).toMatchObject({
      found: true,
      name: 'task.get',
      inputSchema: { properties: { taskId: { type: 'string' } } },
    });
    expect(mailbox.rows()).toEqual([]);
  });

  test('creates an independent task through RPC and ignores spoofed caller provenance', async () => {
    const task = await client.request<TaskCore>('operation.invoke', {
      name: 'task.create',
      input: { title: '  Work  ', priority: 'high', labels: ['test'] },
      caller: { source: 'mcp', sessionId: 'spoofed' },
    });
    expect(task).toMatchObject({
      title: 'Work',
      status: 'open',
      priority: 'high',
      labels: ['test'],
    });
    expect(
      await client.request('operation.invoke', { name: 'task.get', input: { taskId: task.id } })
    ).toEqual(task);
    expect(
      taskDb
        .prepare('SELECT space_id, task_number, created_by_session FROM space_tasks WHERE id = ?')
        .get(task.id)
    ).toEqual({ space_id: null, task_number: null, created_by_session: null });
    expect(mailbox.rows()).toEqual([]);
  });

  test('updates standalone metadata and discovers the shared update schema', async () => {
    const task = await client.request<TaskCore>('operation.invoke', {
      name: 'task.create',
      input: { title: 'Work', description: 'Details', labels: ['one'] },
    });
    const updated = await client.request<TaskCore>('operation.invoke', {
      name: 'task.update',
      input: { taskId: task.id, title: '  Renamed  ', labels: [] },
    });
    expect(updated).toEqual({
      ...task,
      title: 'Renamed',
      labels: [],
      updatedAt: expect.any(Number),
    });
    expect(
      await client.request('operation.invoke', { name: 'task.get', input: { taskId: task.id } })
    ).toEqual(updated);
    const space = new SpaceRepository(taskDb).createSpace({
      name: 'Test',
      slug: 'update',
      workspacePath: '/workspace/update',
    });
    const tasks = new SpaceTaskRepository(taskDb);
    const owned = tasks.createTask({ spaceId: space.id, title: 'Owned', description: '' });
    for (const taskId of [owned.id, 'absent']) {
      expect(
        await client.request('operation.invoke', {
          name: 'task.update',
          input: { taskId, title: 'Changed' },
        })
      ).toBeNull();
    }
    expect(tasks.getTask(owned.id)).toEqual(owned);
    expect(
      await client.request('operation.invoke', {
        name: 'operations.describe',
        input: { name: 'task.update' },
      })
    ).toMatchObject({
      found: true,
      inputSchema: {
        properties: {
          taskId: { type: 'string' },
          title: { type: 'string' },
          dependsOn: { type: 'array' },
        },
      },
    });
    expect(mailbox.rows()).toEqual([]);
  });

  test('replaces standalone dependencies through the update door', async () => {
    const task = createStandaloneTask.run(taskDb, { input: { title: 'Work' } }, fixtureChanges());
    const first = createStandaloneTask.run(taskDb, { input: { title: 'First' } }, fixtureChanges());
    const second = createStandaloneTask.run(
      taskDb,
      { input: { title: 'Second' } },
      fixtureChanges()
    );
    const update = (dependsOn: string[]) =>
      client.request<TaskCore>('operation.invoke', {
        name: 'task.update',
        input: { taskId: task.id, dependsOn },
      });
    expect(await update([first.id])).toMatchObject({ dependsOn: [first.id] });
    expect(await update([second.id])).toMatchObject({ dependsOn: [second.id] });
    expect(await update([])).toMatchObject({ dependsOn: [] });
    expect(await update([task.id])).toBe('self_dependency');
    expect(readTaskCore(taskDb, task.id)).toMatchObject({ title: 'Work', dependsOn: [] });
  });

  test.each([
    {},
    { title: ' ' },
    { priority: 'invalid' },
    { labels: [true] },
    { status: 'done' },
    { spaceId: 'space' },
    { dependsOn: [''] },
    { dependsOn: 'task' },
  ])('rejects invalid metadata patches without changing the task: %j', async (patch) => {
    const task = createStandaloneTask.run(
      taskDb,
      { input: { title: 'Original' } },
      fixtureChanges()
    );
    await expect(
      client.request('operation.invoke', {
        name: 'task.update',
        input: { taskId: task.id, ...patch },
      })
    ).rejects.toThrow();
    expect(readTaskCore(taskDb, task.id)).toEqual(task);
  });

  test('manages standalone lifecycle through RPC without changing Space tasks', async () => {
    const task = createStandaloneTask.run(taskDb, { input: { title: 'Work' } }, fixtureChanges());
    for (const status of [
      'in_progress',
      'blocked',
      'done',
      'in_progress',
      'cancelled',
      'open',
      'archived',
    ]) {
      const result = await client.request<TaskCore>('operation.invoke', {
        name: 'task.transition',
        input: { taskId: task.id, status, ...(status === 'done' ? { result: 'Finished' } : {}) },
      });
      expect(result.status).toBe(status);
      expect(readTaskCore(taskDb, task.id)).toEqual(result);
      if (status === 'done') expect(result.result).toBe('Finished');
      if (status === 'open')
        expect(result).toMatchObject({ result: null, startedAt: null, completedAt: null });
    }
    expect(
      await client.request('operation.invoke', {
        name: 'task.transition',
        input: { taskId: task.id, status: 'open' },
      })
    ).toBe('invalid_transition');
    expect(await client.request('operation.invoke', { name: 'task.list' })).toEqual({
      tasks: [],
      total: 0,
      nextCursor: null,
      scope: { standalone: true },
    });
    const space = new SpaceRepository(taskDb).createSpace({
      name: 'Test',
      slug: 'transition',
      workspacePath: '/workspace/transition',
    });
    const tasks = new SpaceTaskRepository(taskDb);
    const owned = tasks.createTask({ spaceId: space.id, title: 'Owned', description: '' });
    for (const taskId of [owned.id, 'absent']) {
      expect(
        await client.request('operation.invoke', {
          name: 'task.transition',
          input: { taskId, status: 'done' },
        })
      ).toBeNull();
    }
    expect(tasks.getTask(owned.id)).toEqual(owned);
    expect(
      await client.request('operation.invoke', {
        name: 'operations.describe',
        input: { name: 'task.transition' },
      })
    ).toMatchObject({
      found: true,
      inputSchema: {
        properties: {
          status: { enum: ['open', 'in_progress', 'blocked', 'done', 'cancelled', 'archived'] },
        },
      },
    });
    expect(mailbox.rows()).toEqual([]);
  });

  test('returns lifecycle rejection codes and rejects invalid schemas before writing', async () => {
    const task = createStandaloneTask.run(taskDb, { input: { title: 'Work' } }, fixtureChanges());
    expect(
      await client.request('operation.invoke', {
        name: 'task.transition',
        input: { taskId: task.id, status: 'blocked', result: 'No' },
      })
    ).toBe('result_requires_done');
    for (const patch of [
      { status: 'approved' },
      { status: 'rate_limited' },
      { status: 'done', result: true },
      { status: 'done', title: 'Changed' },
    ]) {
      await expect(
        client.request('operation.invoke', {
          name: 'task.transition',
          input: { taskId: task.id, ...patch },
        })
      ).rejects.toThrow();
    }
    expect(readTaskCore(taskDb, task.id)).toEqual(task);
  });

  test('stores normalized numeric labels and lifecycle results through RPC', async () => {
    const task = createStandaloneTask.run(
      taskDb,
      { input: { title: 'Numeric variants' } },
      fixtureChanges()
    );
    expect(
      await client.request('operation.invoke', {
        name: 'task.update',
        input: { taskId: task.id, labels: [1] },
      })
    ).toMatchObject({ labels: ['1'] });
    expect(
      await client.request('operation.invoke', {
        name: 'task.transition',
        input: { taskId: task.id, status: 'done', result: 2 },
      })
    ).toMatchObject({ status: 'done', result: '2' });
    expect(readTaskCore(taskDb, task.id)).toMatchObject({
      labels: ['1'],
      result: '2',
      status: 'done',
    });
  });

  test('lists standalone pages and explicit Space/status scopes through RPC', async () => {
    const space = new SpaceRepository(taskDb).createSpace({
      workspacePath: '/workspace/list',
      slug: 'list',
      name: 'List',
    });
    const owned = new SpaceTaskRepository(taskDb).createTask({
      spaceId: space.id,
      title: 'Owned',
      description: '',
    });
    const created = await Promise.all(
      ['A', 'B'].map((title) =>
        client.request<TaskCore>('operation.invoke', { name: 'task.create', input: { title } })
      )
    );
    const page = await client.request<{
      tasks: TaskCore[];
      nextCursor: { createdAt: number; id: string };
    }>('operation.invoke', { name: 'task.list', input: { limit: 1 } });
    expect(page.tasks).toHaveLength(1);
    expect(page.nextCursor).toEqual({ createdAt: page.tasks[0].createdAt, id: page.tasks[0].id });
    const last = await client.request<{ tasks: TaskCore[]; nextCursor: null }>('operation.invoke', {
      name: 'task.list',
      input: { limit: 1, before: page.nextCursor },
    });
    expect(last.nextCursor).toBeNull();
    expect([...page.tasks, ...last.tasks].map((task) => task.id).sort()).toEqual(
      created.map((task) => task.id).sort()
    );
    expect(
      await client.request('operation.invoke', {
        name: 'task.list',
        input: { spaceId: space.id, status: 'open' },
      })
    ).toEqual({
      tasks: [readTaskCore(taskDb, owned.id)],
      total: 1,
      nextCursor: null,
      scope: { spaceId: space.id },
    });
    taskDb.prepare("UPDATE space_tasks SET status = 'archived' WHERE id = ?").run(created[0].id);
    expect(await client.request('operation.invoke', { name: 'task.list' })).toEqual({
      tasks: [created[1]],
      total: 1,
      nextCursor: null,
      scope: { standalone: true },
    });
    expect(
      await client.request('operation.invoke', {
        name: 'task.list',
        input: { status: 'archived' },
      })
    ).toMatchObject({ tasks: [{ id: created[0].id }], nextCursor: null });
    expect(
      await client.request('operation.invoke', {
        name: 'operations.describe',
        input: { name: 'task.list' },
      })
    ).toMatchObject({ found: true, inputSchema: { properties: { limit: { maximum: 100 } } } });
    expect(mailbox.rows()).toEqual([]);
  });

  test.each([
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { status: 'invalid' },
    { spaceId: '' },
    { before: { id: 'task' } },
    { before: { createdAt: 1, id: '' } },
    { unexpected: true },
  ])('rejects invalid task listing input: %j', async (input) => {
    await expect(
      client.request('operation.invoke', { name: 'task.list', input })
    ).rejects.toThrow();
  });

  test.each([
    { title: ' ' },
    { title: 'Work', priority: 'invalid' },
    { title: 'Work', spaceId: 'space' },
    { title: 'Work', creatorSessionId: 'spoofed' },
  ])('rejects invalid task creation before writing: %j', async (input) => {
    await expect(
      client.request('operation.invoke', { name: 'task.create', input })
    ).rejects.toThrow();
    expect(taskDb.prepare('SELECT id FROM space_tasks').all()).toEqual([]);
  });

  test('rejects invalid operation input without persisting', async () => {
    await expect(
      client.request('operation.invoke', {
        name: 'message.send',
        input: { sessionId: '', message },
      })
    ).rejects.toThrow();
    expect(mailbox.rows()).toEqual([]);
  });

  test('keeps existing handlers and supports unregistering only the new endpoint', async () => {
    server.onRequest('message.send', () => ({ legacy: true }));
    expect(await client.request('message.send', {})).toEqual({ legacy: true });
    unregister();
    await expect(
      client.request('operation.invoke', {
        name: 'message.send',
        input: { sessionId: 'destination', message },
      })
    ).rejects.toThrow('No handler');
    expect(await client.request('message.send', {})).toEqual({ legacy: true });
    expect(mailbox.rows()).toEqual([]);
  });
});
