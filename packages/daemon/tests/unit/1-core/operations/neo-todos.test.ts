import { approveMatter } from '../../helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { existingTodoTarget } from '../../helpers/todo-check-packs.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  createNeoTodoOperations,
  type NeoTodoControls,
} from '../../../../src/lib/neo/todo-operations.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { stepCardDraft } from '../../helpers/step-card.ts';
import { openHumanCard } from '../../../../src/lib/neo/human-card.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const owner: OperationCaller = { source: 'mcp', sessionId: 'neo-a', role: 'neo' };
const other: OperationCaller = { source: 'mcp', sessionId: 'neo-b', role: 'neo' };

function setup(packs: NeoPack[] = []) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  packs = [...createTodoCheckPacks(db), ...packs];
  let changes = 0;
  const stopped: string[] = [];
  const repo = new NeoAskTodoRepository(db, () => changes++);
  approveMatter(
    repo,
    repo.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo-a',
      originMessageId: 'm1',
      title: 'Ship login fix',
      sourcePlan: null,
      request: 'Fix login and ship it',
      createdAt: 1,
    })
  );
  const stopFails = { value: false };
  let advanced = 0;
  const ops = Object.fromEntries(
    createNeoTodoOperations(
      repo,
      new NeoTodoSessionRepository(db),
      {
        readWorkerStatus: async () => null,
        resolveTarget: existingTodoTarget,
        recompute: async (todo, patch) => repo.updateTodo(todo, patch, Date.now()),
        advance: async () => {
          advanced++;
        },
        proceed: async () => ({ ok: false as const, reason: 'no session' }),
        retry: async () => ({ ok: false as const, reason: 'not failed' }),
        stop: async (todo) => {
          stopped.push(todo.id);
          return stopFails.value ? 'stop_failed: driver offline' : null;
        },
      },
      () => packs,
      () => null
    ).map((op) => [op.name, op])
  );
  const call = async (name: string, input: unknown, caller = owner) =>
    (await ops[name].execute(
      ops[name].inputSchema.parse(withTodoOperationWork(name, input)),
      caller
    )) as { ok: true; todo: NeoTodo; todos: NeoTodo[] } | { ok: false; reason: string };
  return {
    db,
    repo,
    call,
    stopped,
    stopFails,
    changes: () => changes,
    advanced: () => advanced,
  };
}

describe('neo.todo operations', () => {
  test('the model is offered path evidence for new work', () => {
    const add = createNeoTodoOperations(
      {} as NeoAskTodoRepository,
      {} as NeoTodoSessionRepository,
      {} as NeoTodoControls,
      () => [],
      () => null
    ).find((op) => op.name === 'neo.todo.add')!;
    expect(add.description).toContain('core.evidence {path: absolute path}');
    expect(add.description).not.toContain('core.evidence {artifact:');
  });
  test('adds todos in order and marks the ones added after work started', async () => {
    const { repo, call, changes } = setup();
    const first = await call('neo.todo.add', {
      plan: false,
      after: [],
      askId: 'ask',
      title: 'Fix login',
      doneWhen: 'PR merged',
      check: { pack: 'coding', kind: 'pr_merged' },
      instruction: 'Fix the login bug and open a PR.',
      target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'dev-1' } },
    });
    if (!first.ok) throw new Error(first.reason);
    expect(first.todo).toMatchObject({
      position: 0,
      state: 'todo',
      check: { pack: 'coding', kind: 'pr_merged', params: {} },
      addedAfterStart: false,
    });
    repo.updateTodo(first.todo, { state: 'doing', startedAt: 5 }, 5);
    const second = await call('neo.todo.add', {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'Deploy',
      instruction: 'Do the step.',
      doneWhen: 'Both daemons run it',
    });
    if (!second.ok) throw new Error(second.reason);
    expect(second.todo).toMatchObject({
      position: 1,
      instruction: 'Do the step.',
      addedAfterStart: true,
    });
    expect(repo.listTodos('ask').map((todo) => todo.title)).toEqual(['Fix login', 'Deploy']);
    expect(changes()).toBeGreaterThan(0);
  });

  test('worker naming guidance uses the project and a number', () => {
    const add = createNeoTodoOperations(
      {} as NeoAskTodoRepository,
      {} as NeoTodoSessionRepository,
      {} as NeoTodoControls,
      () => [],
      () => null
    ).find((op) => op.name === 'neo.todo.add')!;
    expect(add.description).toContain('project and a number');
    expect(add.description).not.toContain('neo-ios dev 1');
    expect(add.description).toContain('never for a task');
  });

  test('accepts only start and send targets', () => {
    const add = createNeoTodoOperations(
      {} as NeoAskTodoRepository,
      {} as NeoTodoSessionRepository,
      {} as NeoTodoControls,
      () => [],
      () => null
    ).find((op) => op.name === 'neo.todo.add')!;
    const input = {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'T',
      doneWhen: 'D',
      instruction: 'Do',
    };
    const ref = { adapter: 'hyperneo', id: 'dev-1' };
    expect(add.inputSchema.safeParse({ ...input, target: { verb: 'send', ref } }).success).toBe(
      true
    );
    for (const verb of ['adopt', 'read'])
      expect(add.inputSchema.safeParse({ ...input, target: { verb, ref } }).success).toBe(false);
  });

  test('changes only an open ask', async () => {
    const { db, call } = setup();
    db.exec("UPDATE neo_matters SET status = 'done'");
    expect(
      await call('neo.todo.add', {
        plan: false,
        after: [],
        check: pendingTodoCheck,
        askId: 'ask',
        title: 'x',
        instruction: 'Do the step.',
        doneWhen: 'y',
      })
    ).toEqual({
      ok: false,
      reason:
        'ask_settled: this ask is done; the todo was not added. Pass the human message input without askId to open a new ask, or use neo.matter.propose with a new title.',
    });
    expect(
      await call('neo.todo.add', {
        plan: false,
        after: [],
        check: pendingTodoCheck,
        askId: 'none',
        title: 'x',
        instruction: 'Do the step.',
        doneWhen: 'y',
      })
    ).toEqual({
      ok: false,
      reason: 'not_found: no such ask.',
    });
  });

  test('ticks a todo met or reported with evidence', async () => {
    const { call } = setup();
    const added = await call('neo.todo.add', {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'Fix',
      instruction: 'Do the step.',
      doneWhen: 'Merged',
    });
    if (!added.ok) throw new Error(added.reason);
    expect(await call('neo.todo.edit', { todoId: added.todo.id, done: 'met' })).toEqual({
      ok: false,
      reason: 'evidence_missing: ticking a todo needs evidence.',
    });
    const met = await call('neo.todo.edit', {
      todoId: added.todo.id,
      title: 'Fix login',
      done: 'met',
      evidence: '#12 merged',
    });
    expect(met.ok && met.todo).toMatchObject({
      title: 'Fix login',
      state: 'blocked',
      blockedBy: 'check',
      finishedAt: null,
      evidence: '#12 merged',
      report: null,
    });
    const reported = await call('neo.todo.edit', {
      todoId: added.todo.id,
      done: 'reported',
      evidence: 'The session says it is fixed',
    });
    expect(reported.ok && reported.todo).toMatchObject({
      state: 'blocked',
      blockedBy: 'check',
      report: 'The session says it is fixed',
    });
  });

  test('removes a todo with its reason and replacement', async () => {
    const { call, stopped } = setup();
    const old = await call('neo.todo.add', {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'Old',
      instruction: 'Do the step.',
      doneWhen: 'x',
    });
    const next = await call('neo.todo.add', {
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'New',
      instruction: 'Do the step.',
      doneWhen: 'x',
      plan: false,
      after: [],
    });
    if (!old.ok || !next.ok) throw new Error('add failed');
    const removed = await call('neo.todo.remove', {
      todoId: old.todo.id,
      reason: 'The human chose a new session',
      replacedBy: next.todo.id,
    });
    expect(removed.ok && removed.todo).toMatchObject({
      state: 'removed',
      reason: 'The human chose a new session',
      replacedBy: next.todo.id,
    });
    expect(await call('neo.todo.edit', { todoId: old.todo.id, title: 'x' })).toEqual({
      ok: false,
      reason: 'todo_removed: this todo was removed.',
    });
    expect(stopped).toEqual([old.todo.id]);
  });

  test('refuses to finish a todo while its card waits for the human, and keeps the card', async () => {
    const { call, repo, stopped } = setup();
    const added = await call('neo.todo.add', {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'Fix',
      instruction: 'Do the step.',
      doneWhen: 'Merged',
    });
    if (!added.ok) throw new Error(added.reason);
    repo.updateTodo(added.todo, { startedAt: 1 }, 1);
    const card = repo.askQuestion(
      'card-1',
      'ask',
      {
        text: 'Approve step 1?',
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todoId: added.todo.id,
      },
      Date.now()
    );
    const refused = {
      ok: false,
      reason: 'card_unanswered: card card-1 is still waiting for the human.',
    };
    expect(
      await call('neo.todo.edit', { todoId: added.todo.id, done: 'met', evidence: '#12 merged' })
    ).toEqual(refused);
    expect(repo.getQuestion(card.id)?.state).toBe('open');
    expect(repo.getTodo(added.todo.id)?.state).not.toBe('done');
    expect(stopped).toEqual([]);
  });

  test('refuses to finish a human step while a hold card still waits, and keeps it', async () => {
    const { db, call, repo } = setup();
    db.prepare(
      "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('neo-a','Neo','/tmp','2026-11-13T00:00:00Z','2026-11-13T00:00:00Z','active','{}','{}')"
    ).run();
    const added = await call('neo.todo.add', {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'Sign the form',
      instruction: 'Do the step.',
      doneWhen: 'Signed',
    });
    if (!added.ok) throw new Error(added.reason);
    db.prepare('UPDATE neo_todos SET instruction = NULL WHERE id = ?').run(added.todo.id);
    added.todo.instruction = null;
    const card = openHumanCard(
      repo,
      'legacy-step',
      'ask',
      { ...stepCardDraft([added.todo]), todoId: added.todo.id },
      Date.now()
    );
    expect(card.state).toBe('open');
    expect(
      await call('neo.todo.edit', { todoId: added.todo.id, done: 'reported', evidence: 'Signed' })
    ).toEqual({
      ok: false,
      reason: `card_unanswered: card ${card.id} is still waiting for the human.`,
    });
    expect(repo.getQuestion(card.id)?.state).toBe('open');
  });

  test('finishes a todo once its card is answered', async () => {
    const { call, repo } = setup();
    const added = await call('neo.todo.add', {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'Fix',
      instruction: 'Do the step.',
      doneWhen: 'Merged',
    });
    if (!added.ok) throw new Error(added.reason);
    repo.updateTodo(added.todo, { startedAt: 1 }, 1);
    const card = repo.askQuestion(
      'card-1',
      'ask',
      {
        text: 'Approve step 1?',
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todoId: added.todo.id,
      },
      Date.now()
    );
    repo.answerQuestion(card, 'yes', 'button', Date.now());
    const closed = await call('neo.todo.edit', {
      todoId: added.todo.id,
      done: 'reported',
      evidence: 'Approved',
    });
    expect(closed.ok && closed.todo).toMatchObject({ state: 'blocked', blockedBy: 'check' });
    expect(repo.getQuestion(card.id)).toMatchObject({ state: 'answered', answer: 'yes' });
  });

  test('an added todo with work asks the queue to start it in any Neo turn', async () => {
    const { call, advanced } = setup();
    const added = await call('neo.todo.add', {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'Fix',
      doneWhen: 'Merged',
      instruction: 'Fix it',
      target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } },
    });
    expect(added).toMatchObject({ ok: true, todo: { state: 'todo', blockedBy: null } });
    expect(advanced()).toBe(1);
    await call('neo.todo.add', {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      askId: 'ask',
      title: 'Note',
      instruction: 'Do the step.',
      doneWhen: 'Written',
    });
    expect(advanced()).toBe(1);
  });

  test('an added todo with work opens no Start card', async () => {
    const { repo, call } = setup();
    const target = { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } };
    for (const title of ['Fix', 'Deploy'])
      await call('neo.todo.add', {
        plan: false,
        after: [],
        check: pendingTodoCheck,
        askId: 'ask',
        title,
        doneWhen: 'Live',
        instruction: `${title} it`,
        target,
      });
    expect(repo.listQuestions('ask')).toEqual([]);
    expect(repo.listTodos('ask').map((todo) => [todo.title, todo.state, todo.blockedBy])).toEqual([
      ['Fix', 'todo', null],
      ['Deploy', 'todo', null],
    ]);
    expect(repo.listTodos('ask').every((todo) => todo.approvedAt !== null)).toBe(true);
  });
});

describe('a pack owns its check', () => {
  const gauge = {
    id: 'gauge',
    describe: 'gauges',
    instructions: () => null,
    todos: {
      doneWhen: (check) => `gauge ${check.kind} reads ${String(check.params.target)}`,
      refuse: (draft) => (draft.instruction === 'Guess.' ? 'gauge needs a reading' : null),
    },
  } as NeoPack;
  const target = { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } };
  const check = { pack: 'gauge', kind: 'level', params: { target: 5 } };

  test('rewords a check-derived done-when like any other wording', async () => {
    const { call } = setup([gauge]);
    const added = await call('neo.todo.add', {
      plan: false,
      after: [],
      askId: 'ask',
      title: 'Fill it',
      doneWhen: 'Full enough',
      check,
      instruction: 'Fill the tank.',
      target,
    });
    if (!added.ok) throw new Error(added.reason);
    const edited = await call('neo.todo.edit', {
      todoId: added.todo.id,
      doneWhen: 'gauge level reads 6',
    });
    expect(edited.ok && edited.todo.doneWhen).toBe('gauge level reads 6');
    expect(edited.ok && edited.todo.check).toEqual(check);
  });

  test("writes the todo's done-when from its check, and rewords it on request", async () => {
    const { call } = setup([gauge]);
    const added = await call('neo.todo.add', {
      plan: false,
      after: [],
      askId: 'ask',
      title: 'Fill it',
      doneWhen: 'Full enough',
      check,
      instruction: 'Fill the tank.',
      target,
    });
    if (!added.ok) throw new Error(added.reason);
    expect(added.todo.doneWhen).toBe('gauge level reads 5');
    expect(await call('neo.todo.edit', { todoId: added.todo.id, doneWhen: 'Half' })).toMatchObject({
      ok: true,
      todo: { doneWhen: 'Half' },
    });
  });

  test('a legacy completion sentence is reworded like any other wording', async () => {
    const { repo, call } = setup([gauge]);
    const old = repo.addTodo(
      'old',
      'ask',
      { title: 'Fill it', doneWhen: 'Full enough', check, instruction: 'Fill.', named: null },
      1
    );
    const edited = await call('neo.todo.edit', { todoId: old.id, doneWhen: 'Half full' });
    expect(edited.ok && edited.todo.doneWhen).toBe('Half full');
  });

  test('a writer-flagged pack the writer does not cover falls back to the generic add', async () => {
    const { call } = setup([{ ...gauge, todos: { ...gauge.todos, writerAdd: true } } as NeoPack]);
    const added = await call('neo.todo.add', {
      plan: false,
      after: [],
      askId: 'ask',
      title: 'Fill it',
      doneWhen: 'Full enough',
      check,
      instruction: 'Fill the tank.',
      target,
    });
    expect(added.ok && added.todo.doneWhen).toBe('gauge level reads 5');
  });

  test('refuses a check its pack refuses, and adds nothing', async () => {
    const { repo, call } = setup([gauge]);
    expect(
      await call('neo.todo.add', {
        plan: false,
        after: [],
        askId: 'ask',
        title: 'Fill it',
        instruction: 'Guess.',
        doneWhen: 'Full',
        check,
      })
    ).toEqual({ ok: false, reason: 'check_refused: gauge needs a reading' });
    expect(repo.listTodos('ask')).toEqual([]);
  });
});
