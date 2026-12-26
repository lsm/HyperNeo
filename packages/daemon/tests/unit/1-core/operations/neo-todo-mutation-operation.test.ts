import { existingTodoTarget } from '../../helpers/todo-check-packs.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTodoCheckPacks } from '../../helpers/todo-check-packs.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import type { NeoRequestReply } from '../../../../src/lib/neo/request-todo.ts';
import { vi } from 'vitest';
import type { AdapterIdentity } from '../../../../src/lib/drivers/types.ts';
import { neoRemainingKey } from '../../../../src/lib/neo/todo-remaining.ts';
import { neoPlanCheckWrites } from '../../../../src/storage/repositories/neo-plan-check-worker.ts';

type Receipt = { ok: false; reason: string } | { ok: true; todo: NeoTodo; records?: string[] };
describe('Writer-backed todo operation activation', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  let gateway: DbGateway;
  let order: string[];
  let stopFailure: string | null;
  let projectionCalls: number;
  let duringStop: (() => void) | null;
  let beforeWrite: (() => void) | null;
  let checkDone: boolean;
  let workerRemotes: string[] | undefined;
  let identity: AdapterIdentity | undefined;
  let advance: () => Promise<unknown>;
  let askedDoers: string[];
  let call: (
    name: string,
    input: object,
    role?: 'neo' | 'direct_task_worker',
    cloneSessionId?: string
  ) => Promise<Receipt>;
  let registry: ReturnType<typeof createOperationRegistry>;
  let packs: ReturnType<typeof createTodoCheckPacks>;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    store = new NeoAskTodoRepository(db);
    gateway = new DbGateway(':memory:', db);
    order = [];
    stopFailure = null;
    projectionCalls = 0;
    duringStop = null;
    beforeWrite = null;
    checkDone = true;
    askedDoers = [];
    workerRemotes = undefined;
    identity = undefined;
    gateway.onChanges = () => {
      order.push('commit');
    };
    packs = createTodoCheckPacks(db);
    packs.find((pack) => pack.id === 'coding')!.todos!.check = async () => ({
      done: checkDone,
      evidence: null,
    });
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Atomic operations',
      request: 'Commit first',
      createdAt: 1,
    });
    for (const id of ['first', 'peer'])
      store.addTodo(
        id,
        'ask',
        {
          approvedAt: 1,
          title: id,
          doneWhen: 'Merged',
          check: { pack: 'coding', kind: 'pr_merged', params: { urls: [] } },
          instruction: id === 'peer' ? 'Next task' : null,
          named: null,
        },
        1
      );
    const stop = async () => {
      order.push('stop');
      duringStop?.();
      return stopFailure;
    };
    const start = async (id: string) => {
      order.push(`start:${id}`);
      expect(store.getTodo('first')!.state).toBe('done');
      store.updateTodo(store.getTodo(id)!, { state: 'doing', startedAt: 3 }, 3);
      return { ok: true as const, todo: store.getTodo(id)! };
    };
    advance = () => start('peer');
    const legacy = (writeHold: Parameters<typeof createNeoTodoOperations>[7]) =>
      createNeoTodoOperations(
        store,
        new NeoTodoSessionRepository(db),
        {
          resolveTarget: existingTodoTarget,
          recompute: async () => {
            throw new Error('Legacy mutation write was called');
          },
          advance: async () => {},
          stop,
          proceed: async () => ({ ok: false as const, reason: 'unused' }),
          retry: async () => ({ ok: false as const, reason: 'unused' }),
          readWorkerStatus: async () => null,
        },
        () => packs,
        () => null,
        undefined,
        undefined,
        writeHold
      );
    registry = createOperationRegistry(
      wireNeoTodoMutations(legacy, {
        gateway,
        write: (...args) => {
          beforeWrite?.();
          return gateway.run(...args);
        },
        packs: () => packs,
        artifact: () => null,
        stop,
        resolveTarget: async (ref) => ({ value: ref, workerRemotes }),
        identity: async () => identity,
        advance: () => advance(),
        askDoer: async (todoId) => {
          askedDoers.push(todoId);
        },
        changed: () => {
          order.push('announce');
        },
        project: async (todos) => {
          projectionCalls++;
          return todos.map((todo) => ({ ...todo, worker: null }));
        },
      })
    );
    call = async (name, input, role = 'neo', cloneSessionId) => {
      const result = await invokeOperation(registry, name, input, {
        source: 'mcp',
        sessionId: 'neo',
        role,
        cloneSessionId,
      });
      if (result.kind !== 'completed') throw new Error(result.message);
      expect(result.kind).toBe('completed');
      return result.value as Receipt;
    };
  });
  afterEach(async () => {
    await gateway.close();
    db.close();
  });

  test('an edit introducing a coding check refuses an unknown worker repository before commit', async () => {
    const current = store.updateTodo(
      store.getTodo('first')!,
      {
        check: { pack: 'core', kind: 'evidence', params: { path: '/synthetic/pending' } },
      },
      2
    );
    order.length = 0;
    expect(
      await call('neo.todo.edit', {
        todoId: current.id,
        check: {
          pack: 'coding',
          kind: 'pr_merged',
          params: { urls: ['https://github.com/example/repo/pull/1'] },
        },
        instruction: 'Implement the change',
        target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'worker' } },
      })
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^worker_repository_mismatch:/) });
    expect(store.getTodo(current.id)).toEqual(current);
    expect(new NeoTodoSessionRepository(db).get(current.id)).toBeNull();
    expect(order).toEqual([]);
  });

  test.each([
    { verb: 'start', adapter: 'codex-desktop', model: 'gpt-x' },
    { verb: 'send', ref: { adapter: 'codex-desktop', id: 'worker' }, effort: 'high' },
  ])('an edit giving a local $verb target without the triple is refused', async (target) => {
    identity = { fixedProvider: 'openai', configurable: true };
    const before = store.getTodo('first');
    expect(
      await call('neo.todo.edit', { todoId: 'first', instruction: 'Implement it', target })
    ).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^identity_required: .*missing: /),
    });
    expect(store.getTodo('first')).toEqual(before);
    expect(new NeoTodoSessionRepository(db).get('first')).toBeNull();
  });

  test('an edit giving a complete local send target is admitted', async () => {
    identity = { fixedProvider: 'openai', configurable: true };
    advance = async () => undefined;
    expect(
      await call('neo.todo.edit', {
        todoId: 'first',
        instruction: 'Implement it',
        target: {
          verb: 'send',
          ref: { adapter: 'codex-desktop', id: 'worker' },
          model: 'gpt-x',
          effort: 'high',
        },
      })
    ).toMatchObject({ ok: true });
  });

  test('a repo-less edit inherits its sibling repository and requires a start place', async () => {
    db.prepare('UPDATE pack_coding_todos SET repo = ? WHERE todo_id = ?').run(
      'github.com/example/repo',
      'peer'
    );
    const before = store.getTodo('first');
    expect(
      await call('neo.todo.edit', {
        todoId: 'first',
        instruction: 'Implement the change',
        target: { verb: 'start', adapter: 'hyperneo' },
      })
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^place_required:/) });
    expect(store.getTodo('first')).toEqual(before);
    expect(new NeoTodoSessionRepository(db).get('first')).toBeNull();
    expect(order).toEqual([]);
  });

  test('edited check clues take precedence over a historical ask repository', async () => {
    db.prepare('UPDATE neo_matters SET repo = ? WHERE id = ?').run('github.com/example/old', 'ask');
    workerRemotes = ['https://github.com/example/new.git'];
    advance = async () => undefined;
    checkDone = false;
    expect(
      await call('neo.todo.edit', {
        todoId: 'first',
        instruction: 'Implement the change',
        check: {
          pack: 'coding',
          kind: 'pr_merged',
          params: { urls: ['https://github.com/example/new/pull/1'] },
        },
        target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'worker' } },
      })
    ).toMatchObject({ ok: true });
    expect(new NeoTodoSessionRepository(db).get('first')).toMatchObject({ verb: 'send' });
  });

  test('edit uses the atomic command and returns the entire committed report', async () => {
    const text = 'Complete report 🦊\n'.repeat(20000).trim();
    expect(
      await call('neo.todo.edit', { todoId: 'first', done: 'reported', evidence: text })
    ).toMatchObject({ ok: true, todo: { state: 'done', report: text } });
    expect(order.slice(0, 2)).toEqual(['commit', 'announce']);
  });

  test('an edit closing a todo with a doer waits for the doer to say nothing remains', async () => {
    new NeoTodoSessionRepository(db).claimWorker({ adapter: 'hyperneo', id: 'worker' }, 'first');
    checkDone = false;
    for (const done of ['met', 'reported'])
      expect(
        await call('neo.todo.edit', { todoId: 'first', done, evidence: 'PR 1 merged' })
      ).toMatchObject({ ok: true, todo: { state: 'blocked', blockedBy: 'check' } });
    expect(askedDoers).toEqual([]);
    checkDone = true;
    for (const done of ['met', 'reported'])
      expect(
        await call('neo.todo.edit', { todoId: 'first', done, evidence: 'PR 1 merged' })
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/^remaining_unreported:/) });
    expect(askedDoers).toEqual(['first', 'first']);
    const key = neoRemainingKey(store.getTodo('first')!);
    const asked = { at: 5, key, input: null, doer: 'hyperneo:worker' };
    await gateway.run(neoPlanCheckWrites, { method: 'recordAsked', args: ['first', asked] });
    await gateway.run(neoPlanCheckWrites, {
      method: 'recordRemaining',
      args: [
        { todoId: 'first' },
        { report: { at: 6, session: 'worker', items: [], text: 'Merged 3 PRs' } },
      ],
    });
    expect(
      await call('neo.todo.edit', { todoId: 'first', done: 'met', evidence: 'All PRs merged' })
    ).toMatchObject({ ok: true, todo: { state: 'done', report: 'Merged 3 PRs' } });
  });

  test.each([
    { change: 'adding a link', edit: 'addUrls', kept: true },
    { change: 'adding a link while closing', edit: 'addUrls done', kept: true },
    { change: 'replacing the check', edit: 'check', kept: false },
  ])('after $change the done reply is kept: $kept', async ({ edit, kept }) => {
    new NeoTodoSessionRepository(db).claimWorker({ adapter: 'hyperneo', id: 'worker' }, 'first');
    const url = 'https://github.com/synthetic/repo/pull/1';
    const key = neoRemainingKey(store.getTodo('first')!);
    const asked = { at: 5, key, input: null, doer: 'hyperneo:worker' };
    await gateway.run(neoPlanCheckWrites, { method: 'recordAsked', args: ['first', asked] });
    await gateway.run(neoPlanCheckWrites, {
      method: 'recordRemaining',
      args: [{ todoId: 'first' }, { report: { at: 6, session: 'worker', items: [], text: 'Ok' } }],
    });
    const done = { done: 'met', evidence: 'Merged' };
    checkDone = edit === 'addUrls done';
    const change =
      edit === 'check'
        ? { check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } } }
        : { addUrls: [url], ...(checkDone && done) };
    if (checkDone)
      packs.find((pack) => pack.id === 'coding')!.todos!.check = async () => ({
        done: true,
        evidence: null,
        canPinPlanUrl: true,
      });
    await call('neo.todo.edit', { todoId: 'first', ...change });
    checkDone = true;
    if (edit !== 'addUrls done') await call('neo.todo.edit', { todoId: 'first', ...done });
    expect(store.getTodo('first')!.state === 'done').toBe(kept);
  });

  test('done needs a result: the doer is asked unless a reason gives it', async () => {
    new NeoTodoSessionRepository(db).claimWorker({ adapter: 'hyperneo', id: 'worker' }, 'first');
    expect(await call('neo.todo.done', { todoId: 'first' })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^remaining_unreported:/),
    });
    expect(store.getTodo('first')?.state).not.toBe('done');
    expect(askedDoers).toEqual(['first']);
    askedDoers.length = 0;
    expect(
      await call('neo.todo.done', { todoId: 'first', reason: 'Verified merged' })
    ).toMatchObject({ ok: true, todo: { state: 'done' } });
    expect(askedDoers).toEqual([]);
  });

  test('an agent waits and the human holds, each in its own record', async () => {
    await call('neo.todo.wait', {
      todoId: 'first',
      reason: 'Wait for the deploy.',
      reviewAt: Date.now() + 3_600_000,
    });
    expect(store.getTodo('first')).toMatchObject({
      blockedBy: 'waiting',
      wait: { since: expect.any(Number) },
    });
    await call('neo.todo.wait', { todoId: 'first', reason: null });
    const human = await invokeOperation(
      registry,
      'neo.todo.hold',
      { todoId: 'first', reason: 'Not now.' },
      { source: 'rpc', principal: 'local', device: { deviceId: 'phone', kind: 'human' } }
    );
    expect(human.kind).toBe('completed');
    expect(store.getTodo('first')).toMatchObject({
      blockedBy: 'held',
      hold: { heldAt: expect.any(Number) },
    });
    expect(store.getTodo('first')).not.toHaveProperty('wait');
  });

  test('neo.todo.wait refuses a probe for a HyperNeo worker and leaves the todo doing', async () => {
    new NeoTodoSessionRepository(db).bind('first', { adapter: 'hyperneo', id: 'worker' }, 3);
    store.updateTodo(store.getTodo('first')!, { state: 'doing', startedAt: 3 }, 3);

    expect(
      await call('neo.todo.wait', {
        todoId: 'first',
        reason: 'Wait for the queue to drain.',
        reviewAt: Date.now() + 3_600_000,
        probe: { every: 10, ask: 'Check whether the queue is idle.' },
      })
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^probe_unsupported_worker\b/) });
    expect(store.getTodo('first')).toMatchObject({ state: 'doing' });
    expect(store.getTodo('first')).not.toHaveProperty('wait');
  });

  test('neo.todo.wait rolls back a probed wait when its schedule job cannot be saved', async () => {
    new NeoTodoSessionRepository(db).bind('first', { adapter: 'codex-desktop', id: 'worker' }, 3);
    const before = store.updateTodo(store.getTodo('first')!, { state: 'doing', startedAt: 3 }, 3);
    db.exec(`CREATE TRIGGER refuse_probe_job BEFORE INSERT ON job_queue
      WHEN NEW.queue = 'sessionSchedule.fire' BEGIN SELECT RAISE(ABORT, 'job write failed'); END`);

    await expect(
      call('neo.todo.wait', {
        todoId: 'first',
        reason: 'Wait for the queue to drain.',
        reviewAt: Date.now() + 3_600_000,
        probe: { every: 10, ask: 'Check whether the queue is idle.' },
      })
    ).rejects.toThrow('job write failed');
    expect(store.getTodo('first')).toEqual(before);
    expect(
      db.prepare("SELECT id FROM session_schedules WHERE source_kind = 'wait_probe'").all()
    ).toEqual([]);
  });

  test('a todo change returns only the changed todo', async () => {
    const result = await call('neo.todo.wait', {
      todoId: 'first',
      reason: 'Human said wait.',
      reviewAt: Date.now() + 3_600_000,
    });
    expect(result).toMatchObject({
      ok: true,
      todo: { id: 'first', state: 'blocked', blockedBy: 'waiting', worker: null },
    });
    expect(JSON.stringify(result)).not.toContain('Next task');
    expect('todos' in result).toBe(false);
  });

  test('a wait stops a running worker without asking a question, and ends explicitly', async () => {
    store.updateTodo(store.getTodo('first')!, { state: 'doing', startedAt: 3 }, 3);
    stopFailure = 'stop_failed';
    expect(
      await call('neo.todo.wait', {
        todoId: 'first',
        reason: 'Wait for a prerequisite.',
        reviewAt: Date.now() + 3_600_000,
      })
    ).toMatchObject({ ok: false });
    expect(store.getTodo('first')?.state).toBe('doing');
    stopFailure = null;
    expect(
      await call('neo.todo.wait', {
        todoId: 'first',
        reason: 'Wait for a prerequisite.',
        reviewAt: Date.now() + 3_600_000,
      })
    ).toMatchObject({
      ok: true,
      todo: { state: 'blocked', blockedBy: 'waiting' },
    });
    expect(store.todoCards(store.getTodo('first')!)).toEqual([]);
    expect(await call('neo.todo.wait', { todoId: 'first', reason: null })).toMatchObject({
      ok: true,
      todo: { state: 'blocked', blockedBy: 'worker' },
    });
  });

  test.each([false, true])(
    'a wait refuses an open card, including one opened during stop: %s',
    async (late) => {
      store.updateTodo(store.getTodo('first')!, { state: 'doing', startedAt: 3 }, 3);
      const open = () =>
        store.askQuestion(
          'decision',
          'ask',
          {
            kind: 'reply',
            text: 'Answer first',
            todoId: 'first',
            options: null,
            multiple: false,
            yesLabel: null,
            noLabel: null,
          },
          4
        );
      if (late) duringStop = open;
      else open();
      expect(
        await call('neo.todo.wait', {
          todoId: 'first',
          reason: 'Wait.',
          reviewAt: Date.now() + 3_600_000,
        })
      ).toMatchObject({
        ok: false,
        reason: expect.stringContaining('already_waiting'),
      });
      expect(store.getTodo('first')?.blockedBy).toBe('waiting');
      expect(store.getQuestion('decision')?.state).toBe('open');
      expect(order).toEqual(late ? ['stop'] : []);
    }
  );

  test('a wait refuses a worker started after planning', async () => {
    beforeWrite = () =>
      store.updateTodo(store.getTodo('peer')!, { state: 'doing', startedAt: 4 }, 4);
    expect(
      await call('neo.todo.wait', {
        todoId: 'peer',
        reason: 'Wait.',
        reviewAt: Date.now() + 3_600_000,
      })
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('todo_changed'),
    });
    expect(store.getTodo('peer')).toMatchObject({ state: 'doing', startedAt: 4 });
  });

  test('a wait refuses a worker that changed while stopping', async () => {
    store.updateTodo(store.getTodo('first')!, { state: 'doing', startedAt: 3 }, 3);
    duringStop = () => store.updateTodo(store.getTodo('first')!, { startedAt: 4 }, 4);
    expect(
      await call('neo.todo.wait', {
        todoId: 'first',
        reason: 'Wait.',
        reviewAt: Date.now() + 3_600_000,
      })
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('todo_changed'),
    });
    expect(store.getTodo('first')).toMatchObject({ state: 'doing', startedAt: 4 });
  });

  test('releasing a todo an older start answer held still runs through the atomic command', async () => {
    store.updateTodo(
      store.getTodo('peer')!,
      { state: 'blocked', blockedBy: 'held', blockedReason: 'Not ticked.' },
      2
    );
    const released = await invokeOperation(
      registry,
      'neo.todo.hold',
      { todoId: 'peer', reason: null },
      { source: 'rpc', principal: 'local' }
    );
    expect(released).toMatchObject({
      kind: 'completed',
      value: { ok: true, todo: { id: 'peer', state: 'todo', blockedBy: null } },
    });
    expect(order).toEqual(['commit', 'announce']);
  });

  test('a card opened during stop refuses done and reports the session may have stopped', async () => {
    duringStop = () => {
      store.askQuestion(
        'late',
        'ask',
        {
          kind: 'reply',
          text: 'Answer first',
          todoId: 'first',
          options: null,
          multiple: false,
          yesLabel: null,
          noLabel: null,
        },
        2
      );
    };
    expect(await call('neo.todo.done', { todoId: 'first' })).toEqual({
      ok: false,
      reason:
        'card_unanswered: card late is still waiting for the human. Its session may have stopped; the todo is unchanged.',
    });
    expect(store.getTodo('first')?.blockedBy).toBe('waiting');
    expect(store.getQuestion('late')?.state).toBe('open');
    expect(order).toEqual(['stop']);
  });

  test('done stops first, commits, then lets the queue start the successor', async () => {
    const result = await call('neo.todo.done', { todoId: 'first', reason: 'Finished' });
    expect(result).toMatchObject({ ok: true, todo: { state: 'done' } });
    expect(order).toEqual(['stop', 'commit', 'announce', 'start:peer']);
    expect(store.getTodo('peer')?.state).toBe('doing');
  });

  test('done closes a checkless tracked todo', async () => {
    const todo = store.updateTodo(
      store.getTodo('first')!,
      { check: null, state: 'doing', startedAt: 2 },
      2
    );
    new NeoTodoSessionRepository(db).create(todo.id, {
      verb: 'adopt',
      ref: { adapter: 'hyperneo', id: 'tracked-session' },
    });
    expect(
      await call('neo.todo.done', { todoId: todo.id, reason: 'The session reported its result' })
    ).toMatchObject({ ok: true, todo: { state: 'done' } });
  });

  test("Neo's helper cannot finish a todo with no check, and its session keeps running", async () => {
    const todo = store.updateTodo(
      store.getTodo('first')!,
      { check: null, state: 'doing', startedAt: 2 },
      2
    );
    const input = { todoId: todo.id, reason: 'It looks finished' };
    expect(await call('neo.todo.done', input, 'neo', 'neo:clone:helper')).toEqual({
      ok: false,
      reason: expect.stringMatching(/^helper_needs_check:/),
    });
    expect(store.getTodo('first')).toEqual(todo);
    expect(order).toEqual([]);
  });

  test('done refuses an unmet check and leaves the todo and successor unchanged', async () => {
    checkDone = false;
    const before = store.getTodo('first');
    expect(
      await call('neo.todo.done', { todoId: 'first', reason: 'A local note says it merged' })
    ).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^check_unmet:/),
    });
    expect(store.getTodo('first')).toEqual(before);
    expect(order).toEqual([]);
    expect(store.getTodo('peer')?.state).toBe('todo');
  });

  test('done refuses an unanswered linked card and succeeds after its answer', async () => {
    checkDone = false;
    const card = {
      kind: 'reply' as const,
      options: null,
      multiple: false,
      yesLabel: null,
      noLabel: null,
    };
    expect(
      store.askQuestion('shared', 'ask', { ...card, text: 'Which release?' }, 2).todos
    ).toEqual(['first', 'peer']);
    store.askQuestion('own', 'ask', { ...card, text: 'Answer first', todoId: 'first' }, 2);
    store.updateTodo(store.getTodo('first')!, { state: 'doing', startedAt: 2 }, 2);
    store.updateTodo(
      store.getTodo('first')!,
      { state: 'blocked', blockedBy: 'waiting', wait: { since: 2 }, blockedReason: 'Answer first' },
      3
    );
    expect(store.getTodo('first')).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
    expect(await call('neo.todo.done', { todoId: 'first', reason: 'No longer needed' })).toEqual({
      ok: false,
      reason: 'card_unanswered: card own is still waiting for the human.',
    });
    expect(store.getTodo('first')).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
    expect(store.getQuestion('own')?.state).toBe('open');
    expect(store.getQuestion('shared')?.state).toBe('open');
    expect(order).toEqual([]);
    store.answerQuestion(store.getQuestion('own')!, ['Continue'], 'button', 4);
    checkDone = true;
    expect(
      await call('neo.todo.done', { todoId: 'first', reason: 'No longer needed' })
    ).toMatchObject({
      ok: true,
      todo: { state: 'done', evidence: 'No longer needed', blockedBy: null },
    });
    expect(store.getQuestion('own')?.state).toBe('answered');
    expect(store.getQuestion('shared')?.state).toBe('open');
    expect(order.slice(0, 2)).toEqual(['stop', 'commit']);
  });

  test('a block on the human under an open ask-level card still holds the legacy close, and done clears it', async () => {
    store.askQuestion(
      'shared',
      'ask',
      {
        kind: 'reply',
        text: 'Which release?',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
      },
      2
    );
    store.updateTodo(store.getTodo('first')!, { state: 'doing', startedAt: 2 }, 2);
    store.updateTodo(
      store.getTodo('first')!,
      { state: 'blocked', blockedBy: 'waiting', wait: { since: 2 }, blockedReason: 'Answer first' },
      3
    );
    expect(await call('neo.todo.done', { todoId: 'first' })).toMatchObject({
      ok: true,
      todo: { state: 'done', blockedBy: null },
    });
    expect(store.getQuestion('shared')?.state).toBe('open');
  });

  test('done leaves a removed todo as it is', async () => {
    await call('neo.todo.remove', { todoId: 'first', reason: 'Cancelled' });
    order.length = 0;
    expect(await call('neo.todo.done', { todoId: 'first' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('todo_not_live:'),
    });
    expect(store.getTodo('first')!.state).toBe('removed');
    expect(order).toEqual([]);
  });

  const addRequest = (sender: string) => {
    advance = async () => undefined;
    store.addTodo(
      'request',
      'ask',
      {
        approvedAt: 1,
        title: 'Close the merged todo',
        doneWhen: 'Neo replied',
        check: null,
        instruction: null,
        named: { requestFrom: sender },
      },
      1
    );
  };
  const replies = () =>
    (
      db.prepare("SELECT payload FROM job_queue WHERE queue = 'neo.request.reply'").all() as {
        payload: string;
      }[]
    ).map((row) => JSON.parse(row.payload) as NeoRequestReply);

  test('closing a request todo queues one reply to its recorded sender with the outcome', async () => {
    addRequest('stranger');
    expect(
      await call('neo.todo.done', { todoId: 'request', reason: 'Closed it as merged' })
    ).toMatchObject({ ok: true, todo: { state: 'done' } });
    expect(await call('neo.todo.remove', { todoId: 'request', reason: 'Retire' })).toMatchObject({
      ok: true,
    });
    await call('neo.todo.done', { todoId: 'first' });
    expect(replies()).toEqual([
      {
        todoId: 'request',
        to: 'stranger',
        from: 'neo',
        text: 'Neo closed your request "Close the merged todo" as done: Closed it as merged\nTodos added for it: "first" (first), "peer" (peer).',
      },
    ]);
  });

  test('concurrent done and remove of a request queue exactly one answer, the committed one', async () => {
    addRequest('stranger');
    const [done, removed] = await Promise.all([
      call('neo.todo.done', { todoId: 'request', reason: 'Merged' }),
      call('neo.todo.remove', { todoId: 'request', reason: 'Not needed' }),
    ]);
    expect(removed).toMatchObject({ ok: true });
    const winner = done.ok ? 'as done: Merged' : 'as removed: Not needed';
    expect(replies()).toHaveLength(1);
    expect(replies()[0].text).toContain(winner);
  });

  test('a close whose reply cannot be queued commits nothing, and the retry answers once', async () => {
    addRequest('stranger');
    const enqueue = vi
      .spyOn(JobQueueRepository.prototype, 'enqueueUniquePending')
      .mockImplementationOnce(() => {
        throw new Error('synthetic crash before the reply is queued');
      });
    try {
      await expect(
        call('neo.todo.done', { todoId: 'request', reason: 'Merged' })
      ).rejects.toThrow();
      expect(store.getTodo('request')!.state).toBe('todo');
      expect(replies()).toEqual([]);
    } finally {
      enqueue.mockRestore();
    }
    expect(await call('neo.todo.done', { todoId: 'request', reason: 'Merged' })).toMatchObject({
      ok: true,
    });
    expect(replies()).toHaveLength(1);
  });

  test('remove cancels a never-started todo whose check has not passed', async () => {
    checkDone = false;
    expect(
      await call('neo.todo.remove', { todoId: 'first', reason: 'Never started' })
    ).toMatchObject({ ok: true, todo: { state: 'removed', reason: 'Never started' } });
  });

  test('a failed stop leaves the todo unchanged without announcing or dispatching', async () => {
    stopFailure = 'stop_failed: driver offline';
    expect(await call('neo.todo.remove', { todoId: 'first', reason: 'Replaced' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('stop_failed:'),
    });
    expect(store.getTodo('first')!.state).toBe('todo');
    expect(order).toEqual(['stop']);
    expect(projectionCalls).toBe(0);
  });

  test('remove commits the retired todo only after its stop succeeds', async () => {
    store.updateTodo(store.getTodo('first')!, { state: 'done' }, 2);
    expect(await call('neo.todo.remove', { todoId: 'peer', reason: 'Replaced' })).toMatchObject({
      ok: true,
      todo: { state: 'removed', reason: 'Replaced' },
    });
    expect(order).toEqual(['stop', 'commit', 'announce']);
  });

  test('a settled ask stays a successful no-op without stop, announce or dispatch', async () => {
    store.settleMatter(store.getMatter('ask')!, 'done', 'Human settled it', 2);
    expect(await call('neo.todo.done', { todoId: 'first', reason: 'Ignored' })).toMatchObject({
      ok: true,
      todo: { worker: null },
      records: [expect.stringContaining('ask_settled:')],
    });
    expect(order).toEqual([]);
    expect(projectionCalls).toBe(1);
  });

  test('a SQL failure never announces a successful mutation', async () => {
    db.exec(
      "CREATE TRIGGER refuse_ask_touch BEFORE UPDATE ON neo_matters BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END"
    );
    await expect(call('neo.todo.edit', { todoId: 'first', title: 'Ignored' })).rejects.toThrow();
    expect(store.getTodo('first')!.title).toBe('first');
    expect(order).toEqual([]);
  });
});
