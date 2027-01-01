import { checkUiCard } from '../../../../src/lib/neo/packs/coding/ui-screenshots.ts';
import { NEO_BUTTON_ONLY } from '../../../../src/lib/neo/button-only-card.ts';
import { NEO_PLAN_DESIGN_SCOPE } from '../../../../src/lib/neo/plan-design-scope.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { createTodoCheckPacks } from '../../helpers/todo-check-packs.ts';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageHub } from '@hyperneo/shared';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb } from '../../../helpers/database.ts';

test('20707c94: an unlinked stale facts card retires and releases the todo it blocked', async () => {
  const run = mkdtempSync(join(tmpdir(), 'question-retire-'));
  const db = await createTestDb();
  const service = createNeoService(
    db,
    {} as SessionManager,
    { event: () => {} } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  const notes = () => retiredNotices(db.getDatabase());
  const at = Date.now();
  service.packs = () => [];
  try {
    const store = service.todos;
    store.openMatter({
      id: 'ask',
      sessionId: 'neo',
      projectId: null,
      originMessageId: null,
      title: 'Qlark #78',
      request: 'Bot-approve and merge',
      createdAt: at,
    });
    const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'approved.txt') } };
    const worker = store.addTodo(
      'worker',
      'ask',
      { title: 'Worker report', doneWhen: 'Reported', instruction: null, named: null, check },
      at
    );
    store.updateTodo(worker, { state: 'done' }, at + 1);
    writeFileSync(check.params.path, 'Bot APPROVED 16:08Z, five seconds before the card.');
    const waiting = store.addTodo(
      'waiting',
      'ask',
      {
        title: 'Qlark #78: bot-approve and merge',
        doneWhen: 'Merged',
        check: null,
        instruction: null,
        named: null,
      },
      at + 2
    );
    const operation = createNeoQuestionOperations(store, async () => {}).find(
      (op) => op.name === 'neo.question.ask'
    )!;
    const receipt = (await operation.execute(
      operation.inputSchema.parse({
        askId: 'ask',
        todoId: worker.id,
        kind: 'choice',
        options: ['Confirm'],
        text: 'qlark has no review bot and no CI?',
        retireWhen: check,
      }),
      { source: 'mcp', sessionId: 'neo', role: 'neo' }
    )) as { ok: boolean; question: { id: string; todoId?: string } };
    expect(receipt.ok).toBe(true);
    expect(receipt.question.todoId).toBeUndefined();
    expect(store.getTodo(waiting.id)).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
    await service.sweepPacks();
    expect(store.getQuestion(receipt.question.id)).toMatchObject({
      state: 'retired',
      retiredReason: `File ${check.params.path} exists.`,
      answer: null,
      answeredBy: null,
    });
    expect(store.getTodo(waiting.id)).toMatchObject({ state: 'todo', blockedBy: null });
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain(`File ${check.params.path} exists.`);
    expect(notes()[0]).not.toContain('\n');
    await service.sweepPacks();
    expect(notes()).toHaveLength(1);
  } finally {
    service.dispose();
    db.close();
    rmSync(run, { recursive: true, force: true });
  }
});

import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import {
  createQuestionRetirement,
  passedQuestionCheck,
} from '../../../../src/lib/neo/question-retirement.ts';
import type { NeoTodoCheckResult } from '../../../../src/lib/neo/pack-contract.ts';
import { codingMergeCardPolicy } from '../../../../src/lib/neo/packs/coding/merge-card.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createCodingTodoPack,
  CodingTodoPrRepository,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';

function retiredNotices(db: Database): string[] {
  return new JobQueueRepository(db)
    .listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
    .map((job) => (job.payload.message as { message: { content: string } }).message.content);
}

function fixture(path = ':memory:') {
  const db = new Database(path);
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    sessionId: 'neo',
    projectId: null,
    originMessageId: null,
    title: 'Facts',
    request: 'Follow facts',
    createdAt: 1,
  });
  const check = { pack: 'test', kind: 'fact', params: { id: 'observed' } };
  const todo = store.addTodo(
    'todo',
    'ask',
    { title: 'Work', doneWhen: 'Observed', check, instruction: null, named: null },
    1
  );
  const packs = createTodoCheckPacks(db);
  const operation = createNeoQuestionOperations(
    store,
    async () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => [...packs, { id: 'test', todos: { doneWhen: () => 'Fact observed' } }]
  ).find((op) => op.name === 'neo.question.ask')!;
  const ask = async (input: Record<string, unknown>) =>
    operation.execute(
      operation.inputSchema.parse({
        askId: 'ask',
        kind: 'choice',
        options: ['Continue'],
        text: 'Still needed?',
        ...input,
      }),
      { source: 'mcp', sessionId: 'neo', role: 'neo' }
    ) as Promise<{
      ok: boolean;
      reason?: string;
      records?: string[];
      question: import('@hyperneo/shared/types/neo-ask').NeoQuestion;
    }>;
  let result: NeoTodoCheckResult | null = { done: true, evidence: 'Fact observed\nwith detail' };
  let observe = async () => {};
  const retire = createQuestionRetirement(store, () => [
    {
      id: 'test',
      describe: 'Synthetic facts',
      instructions: () => null,
      todos: {
        schema: () => {},
        check: async () => {
          await observe();
          return result;
        },
      },
    },
  ]);
  return {
    db,
    store,
    todo,
    operation,
    check,
    ask,
    retire,
    get notes() {
      return retiredNotices(db);
    },
    result(value: NeoTodoCheckResult | null) {
      result = value;
    },
    during(read: () => Promise<void>) {
      observe = read;
    },
  };
}

test('a matter-only pack cannot retire a standalone question with a missing matter', async () => {
  const f = fixture();
  try {
    const card = f.store.askQuestion(
      'standalone',
      { sessionId: 'neo' },
      {
        text: 'Still needed?',
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        retireWhen: f.check,
      },
      2
    );
    const retire = createQuestionRetirement(f.store, () => [
      {
        id: 'test',
        describe: 'Matter facts',
        instructions: () => null,
        todos: {
          schema: () => {},
          check: async (todo) => ({
            done: !f.store.getMatter(todo.askId),
            evidence: 'The matter was removed.',
          }),
        },
      },
    ]);
    await retire(card, null, 3);
    expect(f.store.getQuestion(card.id)?.state).toBe('open');
    expect(f.notes).toEqual([]);
  } finally {
    f.db.close();
  }
});

test('neo.question.retire-when keeps a design-scope card open while its plan check passes', async () => {
  const f = fixture();
  try {
    const card = f.store.askQuestion(
      'scope',
      'ask',
      {
        text: 'Stop plan "Work" at its design?',
        kind: 'choice',
        options: ['Stop at the design'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todoId: 'todo',
        cause: NEO_PLAN_DESIGN_SCOPE,
        retireWhen: f.check,
      },
      2
    );
    expect(await f.retire(card, null, 3)).toBeNull();
    expect(f.store.getQuestion(card.id)?.state).toBe('open');
    expect(f.notes).toEqual([]);
  } finally {
    f.db.close();
  }
});

test('the schema explains that unlinked cards need retireWhen', async () => {
  const f = fixture();
  try {
    const parsed = f.operation.inputSchema.safeParse({
      askId: 'ask',
      kind: 'choice',
      options: ['Continue'],
      text: 'Need input',
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.message).toContain('retireWhen is required without a linked todo');
    const stale = await f.ask({ todoId: 'gone' });
    expect(stale).toMatchObject({
      ok: false,
      reason: expect.stringContaining('retire_when_required'),
    });
    expect(f.store.listQuestions('ask')).toEqual([]);
  } finally {
    f.db.close();
  }
});

test('a linked question defaults to its todo check and explicit retireWhen overrides it', async () => {
  const f = fixture();
  try {
    const first = await f.ask({ todoId: f.todo.id });
    expect(first.question.retireWhen).toBeUndefined();
    expect(await f.retire(first.question, f.todo, 4)).toMatchObject({
      state: 'retired',
      retiredReason: 'Fact observed\nwith detail',
    });
    const other = { ...f.check, params: { id: 'other' } };
    const next = await f.ask({ todoId: f.todo.id, retireWhen: other });
    expect(next.question.retireWhen).toEqual(other);
    expect(f.store.getTodo(f.todo.id)?.check).toEqual(f.check);
  } finally {
    f.db.close();
  }
});

test('a desktop approval outlives its todo check and closes only on its own check', async () => {
  const f = fixture();
  try {
    const approval = {
      text: 'Pay now',
      kind: 'choice' as const,
      options: ['Approve', "Don't approve"],
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todoId: f.todo.id,
      action: {
        kind: 'payment' as const,
        app: 'com.example.fixture',
        summary: 'Pay now',
        call: { tool: 'click', args: { element_token: 'fixture' } },
      },
    };
    const inherited = f.store.askQuestion('inherited', 'ask', approval, 2);
    expect(await f.retire(inherited, f.todo, 3)).toBeNull();
    expect(f.store.getQuestion(inherited.id)?.state).toBe('open');
    expect(f.notes).toEqual([]);
    const own = f.store.askQuestion('own', 'ask', { ...approval, retireWhen: f.check }, 4);
    expect(await f.retire(own, f.todo, 5)).toMatchObject({ state: 'retired' });
  } finally {
    f.db.close();
  }
});

test.each([
  null,
  { done: false, evidence: null },
  { done: true, evidence: null },
  { done: true, evidence: ' ', failed: 'Unreadable' },
  { done: false, evidence: 'Not yet', blocked: { reason: 'Pending', nextAction: 'Wait' } },
] satisfies (NeoTodoCheckResult | null)[])(
  'unmet or unevidenced checks keep the card open: %j',
  async (result) => {
    const f = fixture();
    try {
      f.result(result);
      expect(passedQuestionCheck(result)).toEqual({ reason: null });
      const card = await f.ask({ retireWhen: f.check });
      await f.retire(card.question, null, 4);
      expect(f.store.getQuestion(card.question.id)?.state).toBe('open');
      expect(f.notes).toEqual([]);
    } finally {
      f.db.close();
    }
  }
);

test('failed reads preserve the card and its hold, and the next successful sweep can retire it', async () => {
  const f = fixture();
  try {
    const card = await f.ask({ retireWhen: f.check });
    f.during(async () => {
      throw new Error('Read failed');
    });
    await expect(f.retire(card.question, null, 4)).rejects.toThrow('Read failed');
    expect(f.store.getQuestion(card.question.id)?.state).toBe('open');
    expect(f.store.getTodo(f.todo.id)?.blockedBy).toBe('waiting');
    expect(f.notes).toEqual([]);
    f.during(async () => {});
    await f.retire(card.question, null, 5);
    expect(f.store.getTodo(f.todo.id)).toMatchObject({ state: 'todo', blockedBy: null });
  } finally {
    f.db.close();
  }
});

test.each(['answered', 'replaced-check', 'settled-ask'] as const)(
  'a late check result cannot retire changed facts: %s',
  async (changed) => {
    const f = fixture();
    try {
      const card = await f.ask({ retireWhen: f.check });
      f.during(async () => {
        if (changed === 'answered')
          f.store.answerQuestion(card.question, 'Human answer', 'chat', 3);
        if (changed === 'replaced-check')
          f.db
            .prepare('UPDATE neo_questions SET retire_when_json = ? WHERE id = ?')
            .run(JSON.stringify({ ...f.check, params: { id: 'new' } }), card.question.id);
        if (changed === 'settled-ask')
          f.db.prepare("UPDATE neo_matters SET status = 'done' WHERE id = 'ask'").run();
      });
      expect(await f.retire(card.question, null, 4)).toBeNull();
      expect(f.store.getQuestion(card.question.id)?.state).toBe(
        changed === 'answered' ? 'answered' : 'open'
      );
      expect(f.notes).toEqual([]);
    } finally {
      f.db.close();
    }
  }
);

test('two simultaneous sweeps retire and notify once, while another open card keeps its hold', async () => {
  const f = fixture();
  try {
    const card = await f.ask({ retireWhen: f.check });
    const { askId } = card.question;
    if (askId === undefined) throw new Error('Expected an attached question');
    f.store.askQuestion(
      'other-card',
      askId,
      {
        text: 'Other human choice',
        todos: [f.todo.id],
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
      },
      1
    );
    await Promise.all([f.retire(card.question, null, 4), f.retire(card.question, null, 4)]);
    expect(f.notes).toHaveLength(1);
    expect(f.store.getTodo(f.todo.id)?.blockedBy).toBe('waiting');
  } finally {
    f.db.close();
  }
});

test('a failed hold release rolls back retirement and sends no notice', async () => {
  const f = fixture();
  try {
    const card = await f.ask({ retireWhen: f.check });
    f.db.exec(
      "CREATE TRIGGER fail_release BEFORE UPDATE ON neo_todos BEGIN SELECT RAISE(ABORT, 'release failed'); END"
    );
    await expect(f.retire(card.question, null, 4)).rejects.toThrow('release failed');
    expect(f.store.getQuestion(card.question.id)?.state).toBe('open');
    expect(f.store.getTodo(f.todo.id)?.blockedBy).toBe('waiting');
    expect(f.notes).toEqual([]);
  } finally {
    f.db.close();
  }
});

test('retireWhen survives migration replay and restart', async () => {
  const run = mkdtempSync(join(tmpdir(), 'question-restart-'));
  const path = join(run, 'daemon.db');
  const f = fixture(path);
  const card = await f.ask({ retireWhen: f.check });
  f.db.close();
  const reopened = new Database(path);
  try {
    runMigrations(reopened, () => {});
    expect(new NeoAskTodoRepository(reopened).getQuestion(card.question.id)?.retireWhen).toEqual(
      f.check
    );
  } finally {
    reopened.close();
    rmSync(run, { recursive: true, force: true });
  }
});

test('an unlinked coding check uses its existing reader without inventing a todo or writing todo caches', async () => {
  const f = fixture();
  try {
    const repository = new CodingTodoPrRepository(f.db);
    const pack = createCodingTodoPack(repository, async (urls) =>
      urls.map((url) => ({
        url,
        state: 'MERGED',
        checks: 'passing',
        review: 'approved',
        title: 'Merged change',
        blockers: [],
      }))
    );
    pack.schema(f.db);
    const retire = createQuestionRetirement(f.store, () => [
      { id: 'coding', describe: 'Coding', instructions: () => null, todos: pack },
    ]);
    const card = await f.ask({
      retireWhen: {
        pack: 'coding',
        kind: 'pr_merged',
        params: { urls: ['https://github.com/synthetic/qlark/pull/78'] },
      },
    });
    expect(await retire(card.question, null, 4)).toMatchObject({
      state: 'retired',
      retiredReason: '#78 merged',
    });
    expect(f.store.getTodo(card.question.id)).toBeNull();
  } finally {
    f.db.close();
  }
});

test('a linked default follows later todo check edits and rejects the old read result', async () => {
  const f = fixture();
  try {
    const card = await f.ask({ todoId: f.todo.id });
    f.during(async () => {
      f.db
        .prepare('UPDATE neo_todos SET check_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...f.check, params: { id: 'later' } }), f.todo.id);
    });
    expect(await f.retire(card.question, f.todo, 4)).toBeNull();
    expect(f.store.getQuestion(card.question.id)?.state).toBe('open');
    expect(f.notes).toEqual([]);
  } finally {
    f.db.close();
  }
});

test('an unavailable legacy pack leaves the question open', async () => {
  const f = fixture();
  try {
    const card = await f.ask({ retireWhen: f.check });
    f.db
      .prepare('UPDATE neo_questions SET retire_when_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...f.check, pack: 'unavailable' }), card.question.id);
    expect(await f.retire(f.store.getQuestion(card.question.id)!, null, 4)).toBeNull();
    expect(f.store.getQuestion(card.question.id)?.state).toBe('open');
    expect(f.notes).toEqual([]);
  } finally {
    f.db.close();
  }
});

test.each([
  { pack: 'missing-pack', kind: 'evidence', params: { path: '/synthetic/result' } },
  { pack: 'core', kind: 'evience', params: { path: '/synthetic/result' } },
  { pack: 'core', kind: 'evidence', params: { path: 'relative-result' } },
])(
  'an unusable explicit retirement check is refused before opening a card: %j',
  async (retireWhen) => {
    const f = fixture();
    try {
      expect(await f.ask({ retireWhen })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^check_(required|refused|unsupported):/),
      });
      expect(f.store.listQuestions('ask')).toEqual([]);
    } finally {
      f.db.close();
    }
  }
);

test('an unlinked coding check returns the pack warning that it needs PR URLs', async () => {
  const f = fixture();
  try {
    const receipt = await f.ask({
      retireWhen: { pack: 'coding', kind: 'pr_merged', params: {} },
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.question.todoId).toBeUndefined();
    expect(receipt.records).toContainEqual(expect.stringMatching(/^pr_merged_needs_urls:/));
  } finally {
    f.db.close();
  }
});

test('a linked coding default checks an existing branch claim before any todo cache read', async () => {
  const f = fixture();
  try {
    const url = 'https://github.com/synthetic/project/pull/78';
    const repository = new CodingTodoPrRepository(f.db);
    const pack = createCodingTodoPack(repository, async () => [
      {
        url,
        state: 'MERGED',
        checks: 'passing',
        review: 'approved',
        title: 'Merged change',
        blockers: [],
        createdAt: 2,
        mergedAt: 3,
      },
    ]);
    pack.schema(f.db);
    const todo = f.store.updateTodo(
      f.todo,
      {
        state: 'doing',
        startedAt: 1,
        check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
      },
      1
    );
    const card = await f.ask({ todoId: todo.id });
    const retire = createQuestionRetirement(f.store, () => [
      { id: 'coding', describe: 'Coding', instructions: () => null, todos: pack },
    ]);
    expect(await retire(card.question, todo, 4)).toMatchObject({
      state: 'retired',
      retiredReason: '#78 merged',
    });
    expect(await pack.check(todo)).toMatchObject({ done: true, evidence: '#78 merged' });
  } finally {
    f.db.close();
  }
});

test('a linked legacy todo without a check needs an explicit retirement condition', async () => {
  const f = fixture();
  try {
    f.store.updateTodo(f.todo, { check: null }, 2);
    expect(await f.ask({ todoId: f.todo.id })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('retire_when_required'),
    });
    expect(f.store.listQuestions('ask')).toEqual([]);
    expect(await f.ask({ todoId: f.todo.id, retireWhen: f.check })).toMatchObject({ ok: true });
  } finally {
    f.db.close();
  }
});

test('a rejected notice enqueue preserves the open card and its hold for the next sweep', async () => {
  const f = fixture();
  try {
    const card = await f.ask({ retireWhen: f.check });
    f.db.exec(
      "CREATE TRIGGER fail_notice BEFORE INSERT ON job_queue WHEN NEW.queue = 'mailbox' BEGIN SELECT RAISE(ABORT, 'notice enqueue failed'); END"
    );
    await expect(f.retire(card.question, null, 4)).rejects.toThrow('notice enqueue failed');
    expect(f.store.getQuestion(card.question.id)?.state).toBe('open');
    expect(f.store.getTodo(f.todo.id)?.blockedBy).toBe('waiting');
    expect(f.notes).toEqual([]);
    f.db.exec('DROP TRIGGER fail_notice');
    expect(await f.retire(card.question, null, 5)).toMatchObject({ state: 'retired' });
    expect(f.store.getTodo(f.todo.id)).toMatchObject({ state: 'todo', blockedBy: null });
    expect(f.notes).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

test('a committed retirement keeps its pending Neo notice across a database restart', async () => {
  const run = mkdtempSync(join(tmpdir(), 'question-notice-restart-'));
  const path = join(run, 'daemon.db');
  const f = fixture(path);
  let closed = false;
  try {
    const card = await f.ask({ retireWhen: f.check });
    await f.retire(card.question, null, 4);
    expect(f.notes).toHaveLength(1);
    f.db.close();
    closed = true;
    const reopened = new Database(path);
    try {
      expect(new NeoAskTodoRepository(reopened).getQuestion(card.question.id)?.state).toBe(
        'retired'
      );
      expect(retiredNotices(reopened)).toHaveLength(1);
      expect(retiredNotices(reopened)[0]).toContain(
        `Retired question ${card.question.id}: Fact observed with detail`
      );
    } finally {
      reopened.close();
    }
  } finally {
    if (!closed) f.db.close();
    rmSync(run, { recursive: true, force: true });
  }
});

test.each(['linked', 'unlinked', 'standalone'] as const)(
  'an explicit %s condition does not change the real todo check',
  async (scope) => {
    const f = fixture();
    try {
      const url = 'https://github.com/synthetic/project/pull/78';
      const repository = new CodingTodoPrRepository(f.db);
      const pack = createCodingTodoPack(repository, async () => [
        {
          url,
          state: 'MERGED',
          checks: 'passing',
          review: 'approved',
          title: 'An earlier change',
          blockers: [],
          createdAt: 2,
          mergedAt: 20,
        },
      ]);
      pack.schema(f.db);
      const todo = f.store.updateTodo(
        f.todo,
        { state: 'doing', startedAt: 10, check: { pack: 'coding', kind: 'pr_merged', params: {} } },
        10
      );
      const retireWhen = { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } };
      const question =
        scope === 'standalone'
          ? f.store.askQuestion(
              'standalone',
              { sessionId: 'neo' },
              {
                text: 'Still needed?',
                kind: 'reply',
                options: null,
                multiple: false,
                noLabel: null,
                yesLabel: null,
                retireWhen,
              },
              15
            )
          : (await f.ask({ ...(scope === 'linked' ? { todoId: todo.id } : {}), retireWhen }))
              .question;
      const retire = createQuestionRetirement(f.store, () => [
        { id: 'coding', describe: 'Coding', instructions: () => null, todos: pack },
      ]);
      expect(await retire(question, scope === 'linked' ? todo : null, 30)).toMatchObject({
        state: 'retired',
        retiredReason: '#78 merged',
      });
      expect(await pack.check(todo)).toMatchObject({ done: false });
      expect(f.store.getTodo(todo.id)?.check).toEqual(todo.check);
    } finally {
      f.db.close();
    }
  }
);

test('standalone approvals follow one current revision per session and PR without consent', async () => {
  const { db, store } = fixture();
  const run = mkdtempSync(join(tmpdir(), 'approval-'));
  const path = process.env.PATH;
  try {
    const tracking = new CodingTodoPrRepository(db);
    const packs = createTodoCheckPacks(db).map((pack) => ({
      ...pack,
      ...(pack.id === 'coding' && {
        cardPolicy: (request: Parameters<typeof codingMergeCardPolicy>[1]) =>
          codingMergeCardPolicy(tracking, request),
      }),
    }));
    const operation = createNeoQuestionOperations(
      store,
      async () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => packs
    ).find((op) => op.name === 'neo.question.ask')!;
    const url = 'https://github.com/example/project/pull/78';
    writeFileSync(join(run, 'gh'), `#!/bin/sh\ncat "${run}/pr.json"\n`, { mode: 0o700 });
    process.env.PATH = run + ':' + path;
    const observe = (head: string, state = 'OPEN', key = url) =>
      writeFileSync(
        join(run, 'pr.json'),
        JSON.stringify({ url: key, headRefOid: head.repeat(40), state })
      );
    const ask = async (head: string, sessionId = 'neo', key = url) => {
      observe(head, 'OPEN', key);
      const receipt = (await operation.execute(
        operation.inputSchema.parse({
          kind: 'choice',
          text: 'Merge this change?',
          options: ['Merge'],
          buttonOnly: true,
          intent: { pack: 'coding', kind: 'merge_approval' },
          retireWhen: {
            pack: 'coding',
            kind: 'pr_merged',
            params: { urls: [key], head: head.repeat(40) },
          },
        }),
        { source: 'mcp', sessionId, role: 'neo' }
      )) as { ok: boolean; question: { id: string } };
      expect(receipt).toMatchObject({ ok: true });
      return receipt.question.id;
    };
    const sweep = async (afterCard?: (id: string) => void) => {
      const retire = createQuestionRetirement(store, () => packs);
      for (const { question, todo } of store.openQuestionChecks()) {
        await retire(question, todo, Date.now());
        afterCard?.(question.id);
      }
    };
    const other = await ask('a', 'other');
    const unrelated = await ask('a', 'neo', url + '1');
    const first = await ask('a');
    const question = store.getQuestion(first)!;
    const withdraw = { kind: 'withdraw', question } as const;
    expect(codingMergeCardPolicy(tracking, withdraw)).toBeNull();
    for (const reply of [
      'Is CI green?',
      'Looks good',
      'Change looks good',
      'Fix is ready',
      'Update was merged',
      'Fix already landed',
      'Do not change the icon',
      'Update the changelog and merge',
      "Correct me if I'm wrong, CI is green, ship it",
      'Fix CI before merging, then approve it',
      '\u5148\u6539\u56fe\u6807\uff0c\u7136\u540e\u5408\u5e76',
      'Change it?',
      '\u6539\u597d\u4e86\uff0c\u5408\u5e76\u5427',
      '\u66f4\u65b0\u4e86\u6587\u6863\uff0c\u53ef\u4ee5\u5408\u5e76\u4e86',
      '\u628a\u56fe\u6807\u6539\u597d\u4e86\uff0c\u5408\u5e76\u5427',
      '\u5148\u66f4\u65b0\u4e86\u6587\u6863\uff0c\u53ef\u4ee5\u5408\u5e76\u4e86',
    ])
      expect(codingMergeCardPolicy(tracking, { ...withdraw, reply })).toBeNull();
    for (const reply of [
      'Change the icon first',
      'Please, change the icon first',
      'Please fix CI before merging',
      'Fix CI',
      'Update docs',
      'Add tests for this',
      '\u5148\u6539\u56fe\u6807',
      '\u628a\u56fe\u6807\u6539\u4e00\u4e0b',
    ])
      expect(codingMergeCardPolicy(tracking, { ...withdraw, reply })).toEqual({ kind: 'withdraw' });
    expect(
      codingMergeCardPolicy(tracking, {
        ...withdraw,
        reply: 'Change the icon first',
        question: { ...question, sessionId: undefined, askId: 'matter' },
      })
    ).toBeNull();
    const second = await ask('b');
    const third = await ask('c');
    expect(await ask('c', 'neo', url + '/files')).toBe(third);
    for (const id of [first, second])
      expect(store.getQuestion(id)).toMatchObject({
        state: 'retired',
        answer: null,
        answeredBy: null,
      });
    for (const id of [other, unrelated, third]) expect(store.getQuestion(id)?.state).toBe('open');
    observe('x');
    await sweep();
    expect(store.getQuestion(third)?.state).toBe('open');
    observe('b');
    await sweep((id) => {
      if (id === other) observe('c');
    });
    expect(store.getQuestion(other)).toMatchObject({ state: 'retired', answer: null });
    expect(store.getQuestion(third)?.state).toBe('open');
    expect(store.getQuestion(unrelated)?.state).toBe('open');
    for (const state of ['CLOSED', 'MERGED']) {
      const id = await ask('c');
      observe('c', state);
      await sweep();
      expect(store.getQuestion(id)).toMatchObject({
        state: 'retired',
        answer: null,
        answeredAt: null,
      });
    }
    const standalone = await ask('c');
    store.addTodo(
      'design',
      'ask',
      {
        title: 'Design',
        plan: true,
        doneWhen: 'Merged',
        instruction: null,
        named: null,
        check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
      },
      Date.now()
    );
    await sweep();
    expect(store.getQuestion(standalone)).toMatchObject({
      state: 'retired',
      retiredReason: 'plan_signoff_is_daemon_owned',
      answer: null,
      answeredAt: null,
    });
    expect(store.getQuestion(unrelated)?.state).toBe('open');
  } finally {
    process.env.PATH = path;
    db.close();
    rmSync(run, { recursive: true, force: true });
  }
});

test('merge approval operations enforce the tracked head and retire without consent', async () => {
  const { db, store, todo } = fixture();
  const neo = { source: 'mcp', sessionId: 'neo', role: 'neo' } as const;
  const human = { source: 'rpc', principal: 'local' } as const;
  const url = 'https://github.com/example/project/pull/78';
  const head = 'a'.repeat(40);
  const check = { pack: 'coding', kind: 'pr_merged', params: { urls: [url], head } };
  let held: boolean | null = false;
  const tracking = new CodingTodoPrRepository(db);
  const packs = createTodoCheckPacks(db).map((pack) => ({
    ...pack,
    ...(pack.id === 'coding' && {
      checkCard: (proposal: Parameters<typeof checkUiCard>[0]) =>
        checkUiCard(
          proposal,
          async () => ({
            ok: true,
            data: {
              files: [{ path: proposal.text === 'Review the changes' ? 'Panel.tsx' : 'server.ts' }],
            },
          }),
          async () => ['example/project']
        ),
      cardPolicy: (request: Parameters<typeof codingMergeCardPolicy>[1]) =>
        codingMergeCardPolicy(tracking, request, async (key) => (key === url ? held : false)),
    }),
  }));
  const registry = createOperationRegistry(
    createNeoQuestionOperations(
      store,
      async () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => packs
    )
  );
  const call = (name: string, input: unknown, caller: typeof neo | typeof human = neo) =>
    invokeOperation(registry, name, input, caller);
  const localizedMerge = '\u5408\u5e76';
  const approval = {
    askId: 'ask',
    kind: 'choice',
    text: 'Merge the project change?',
    options: ['Merge'],
    buttonOnly: true,
    intent: { pack: 'coding', kind: 'merge_approval' },
    retireWhen: check,
  };
  try {
    store.openMatter({
      id: 'pr-matter',
      sessionId: 'neo',
      projectId: null,
      originMessageId: null,
      title: 'Project change',
      request: 'Track the pull request',
      createdAt: 1,
    });
    const tracked = store.addTodo(
      'track',
      'pr-matter',
      {
        title: 'Track the change',
        doneWhen: 'Merged',
        check,
        instruction: null,
        named: null,
      },
      2
    );
    const pr = {
      url,
      head,
      state: 'OPEN',
      checks: 'passing',
      review: 'approved',
      title: 'Change',
      blockers: [],
    } as const;
    tracking.record(tracked.id, [{ ...pr, blockers: [] }], 3);
    for (const scope of [{}, { todoId: todo.id }]) {
      expect(await call('neo.question.ask', { ...approval, ...scope })).toMatchObject({
        kind: 'completed',
        value: { ok: true, question: { askId: 'pr-matter', todoId: tracked.id } },
      });
    }

    const legacy = store.askQuestion(
      'legacy',
      'ask',
      {
        text: approval.text,
        kind: 'choice',
        options: [localizedMerge],
        multiple: false,
        yesLabel: null,
        noLabel: null,
        cause: NEO_BUTTON_ONLY,
        retireWhen: { ...check, params: { urls: [url] } },
      },
      4
    );
    expect(await call('neo.question.get', { questionId: legacy.id })).toMatchObject({
      kind: 'completed',
      value: { question: { discardAction: true } },
    });
    expect(
      await call('neo.question.answer', { questionId: legacy.id, answer: localizedMerge }, human)
    ).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: expect.stringContaining('merge_card_identity') },
    });
    expect(
      await call('neo.question.ask', {
        ...approval,
        options: [localizedMerge],
        retireWhen: { ...check, params: { urls: [url] } },
      })
    ).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: expect.stringContaining('merge_card_identity') },
    });
    expect(
      await call('neo.question.ask', {
        ...approval,
        options: [localizedMerge],
        intent: undefined,
      })
    ).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: expect.stringContaining('merge_card_intent') },
    });
    const discard = { questionId: legacy.id, reason: 'Wrong matter' };
    expect(await call('neo.question.retire', discard)).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: expect.stringContaining('human_decision_required') },
    });
    expect(await call('neo.question.discard', discard)).toMatchObject({
      kind: 'failed',
      code: 'forbidden',
    });
    expect(await call('neo.question.discard', discard, human)).toMatchObject({
      kind: 'completed',
      value: { ok: true },
    });
    expect(await call('neo.question.get', { questionId: legacy.id })).toMatchObject({
      kind: 'completed',
      value: {
        ok: true,
        answeredByHuman: false,
        question: {
          state: 'retired',
          answer: null,
          answeredAt: null,
          retiredReason: 'The human declined to answer: Wrong matter',
        },
      },
    });
    expect(retiredNotices(db)).toEqual([
      expect.stringContaining('declined to answer question legacy'),
    ]);

    tracking.record(todo.id, [{ ...pr, blockers: [] }], 5);
    expect(await call('neo.question.ask', approval)).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: expect.stringContaining('merge_card_ambiguous') },
    });
    expect(store.listQuestions('ask').map(({ id }) => id)).toEqual([legacy.id]);

    const [old, current] = store.listQuestions('pr-matter');
    const nextHead = 'b'.repeat(40);
    tracking.record(tracked.id, [{ ...pr, head: nextHead, blockers: [] }], 6);
    expect(
      await call('neo.question.answer', { questionId: old.id, answer: 'Merge' }, human)
    ).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: expect.stringContaining('question_superseded') },
    });
    expect(await call('neo.question.get', { questionId: old.id })).toMatchObject({
      kind: 'completed',
      value: { ok: true, answeredByHuman: false, question: { state: 'retired', answer: null } },
    });
    const sweep = createQuestionRetirement(store, () => packs);
    expect(await sweep(current, tracked, 7)).toMatchObject({ state: 'retired', answer: null });
    expect(
      await call('neo.question.ask', {
        ...approval,
        replaces: old.id,
        retireWhen: {
          ...check,
          params: { urls: [url], head: nextHead },
        },
      })
    ).toMatchObject({
      kind: 'completed',
      value: { ok: true, question: { askId: 'pr-matter', state: 'open', answer: null } },
    });
    const ordinary = {
      askId: 'pr-matter',
      kind: 'choice',
      text: 'Keep the existing note?',
      options: ['Keep note'],
    };
    expect(
      await call('neo.question.ask', {
        ...ordinary,
        todoId: tracked.id,
        text: 'Review the changes',
      })
    ).toMatchObject({
      value: { ok: false, reason: expect.stringContaining('ui_screenshots_required') },
    });
    const note = { ...ordinary, retireWhen: { ...check, params: { urls: [url] } } };
    const qa = { ...note, nonApprovalPurpose: 'Release timing' };
    held = true;
    for (const draft of [
      note,
      { ...ordinary, todoId: tracked.id },
      {
        ...ordinary,
        text: 'Merge this PR?',
        options: ['Yes'],
        retireWhen: { pack: 'core', kind: 'evidence', params: { path: '/synthetic/observed' } },
      },
      { ...qa, text: 'May I proceed with merging?' },
      { ...qa, options: ['Go ahead and ship'] },
      { ...qa, text: 'Ready for signing off?' },
      { ...qa, text: 'Approve this merge?' },
      { ...qa, document: 'Reply Yes to approve the merge.' },
      { ...qa, options: [localizedMerge] },
      { ...qa, details: { 'Keep note': 'Ship it' } },
      { ...qa, nonApprovalPurpose: 'Merge' },
      {
        ...ordinary,
        text: `Merge ${url}?`,
        retireWhen: { pack: 'core', kind: 'evidence', params: { path: '/synthetic/observed' } },
      },
    ]) {
      expect(await call('neo.question.ask', draft)).toMatchObject({
        kind: 'completed',
        value: { ok: false, reason: expect.stringContaining('merge_approval') },
      });
    }
    held = null;
    expect(await call('neo.question.ask', qa)).toMatchObject({
      kind: 'completed',
      value: { ok: true, question: { state: 'open' } },
    });
    expect(await call('neo.question.ask', note)).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: expect.stringContaining('merge_card_labels_unreadable') },
    });
    held = false;
    for (const input of [
      { ...ordinary, retireWhen: { ...check, params: { urls: [url] } } },
      { ...ordinary, retireWhen: { ...check, params: { urls: [url] } }, buttonOnly: true },
      { ...ordinary, todoId: tracked.id, buttonOnly: true },
    ]) {
      expect(await call('neo.question.ask', input)).toMatchObject({
        kind: 'completed',
        value: { ok: true, question: { askId: 'pr-matter', state: 'open' } },
      });
      const question = store.listQuestions('pr-matter').at(-1)!;
      expect(await call('neo.question.get', { questionId: question.id })).toMatchObject({
        kind: 'completed',
        value: { ok: true, question: { discardAction: true } },
      });
      expect(
        await call('neo.question.answer', { questionId: question.id, answer: 'Keep note' }, human)
      ).toMatchObject({
        kind: 'completed',
        value: { ok: true, question: { answer: ['Keep note'] } },
      });
    }
    const choice = store.askQuestion(
      'choice',
      'pr-matter',
      {
        text: 'When?',
        kind: 'choice',
        options: ['Tonight', 'Later'],
        multiple: false,
        yesLabel: null,
        noLabel: null,
        todoId: tracked.id,
      },
      10
    );
    const input = { questionId: choice.id, reason: 'Discard requested from the card' };
    expect(await call('neo.question.discard', input, human)).toMatchObject({ value: { ok: true } });
    expect(store.getQuestion(choice.id)).toMatchObject({
      state: 'retired',
      answer: null,
      answeredAt: null,
      retiredReason: expect.stringContaining('declined to answer'),
    });
    expect(
      retiredNotices(db).filter((text) => text.includes('declined to answer question choice'))
    ).toHaveLength(1);
  } finally {
    db.close();
  }
});
