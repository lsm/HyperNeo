import { describe, expect, test } from 'bun:test';
import type { WorkAdapter } from '../../../../src/lib/drivers/types';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository';
import { WorkerInputJobs } from '../../../../src/storage/repositories/worker-input-worker';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

const place = { machine: 'imac', folder: '/focus/repo', name: 'repo' };
const neo = { source: 'mcp' as const, sessionId: 'neo', role: 'neo' as const };

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const inputs = new WorkerInputJobs(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: null,
    title: 'repo',
    request: 'repo',
    createdAt: 1,
  });
  store.addTodo(
    'build',
    'ask',
    { title: 'Build', doneWhen: 'Built', check: null, instruction: 'Build it.', named: null },
    1
  );
  const adapter: WorkAdapter = {
    id: 'claude-desktop',
    capabilities: ['find', 'start', 'send', 'status'],
    find: () => [],
    status: async (ref) => ({
      ok: true,
      value: { ref, title: ref.id, place, status: 'done', lastActivityAt: 1 },
    }),
    start: async (request) => ({
      ok: true,
      value: {
        ref: { adapter: 'claude-desktop', id: 'worker' },
        title: request.title,
        place,
        status: 'running',
        lastActivityAt: 2,
      },
    }),
    send: async () => ({ ok: true, value: { delivered: true } }),
  };
  const registry = createOperationRegistry(
    createWorkVerbOperations({
      adapters: () => [adapter],
      remote: { list: () => [], invoke: async () => ({}) },
      daemonName: 'imac',
      acceptedTodo: (todoId) => !!store.getTodo(todoId),
      isOpenTodo: (todoId) =>
        ['todo', 'doing', 'blocked'].includes(store.getTodo(todoId)?.state ?? ''),
      bindStartedTodo: async (todoId, ref) => sessions.bindStarted(todoId, ref, 5),
      queueInput: async (input, from, caller) => inputs.accept(input, from, caller),
    })
  );
  const storedTarget = (id: string) =>
    JSON.parse(
      (
        db.prepare('SELECT target FROM work_delivery_inputs WHERE id = ?').get(id) as {
          target: string;
        }
      ).target
    );
  return { registry, store, sessions, storedTarget };
}

describe('a manual work.start for a todo', () => {
  test('binds the started worker so later sends reach it', async () => {
    const h = setup();
    const started = await invokeOperation(
      h.registry,
      'work.start',
      { adapter: 'claude-desktop', place, title: 'repo', message: 'Build it.', todoId: 'build' },
      neo
    );
    expect(started).toMatchObject({ kind: 'completed', value: { ok: true } });

    expect(h.store.getTodo('build')).toMatchObject({ state: 'doing', startedAt: 5 });
    expect(h.sessions.readRef('build')).toEqual({ adapter: 'claude-desktop', id: 'worker' });

    const sent = await invokeOperation(
      h.registry,
      'work.send',
      { ref: { adapter: 'claude-desktop', id: 'worker' }, message: 'Also this.', todoId: 'build' },
      neo
    );
    const inputId = (sent as { value: { value: { inputId: string } } }).value.value.inputId;
    expect(h.storedTarget(inputId)).toEqual({
      verb: 'send',
      ref: { adapter: 'claude-desktop', id: 'worker' },
    });
  });
});
