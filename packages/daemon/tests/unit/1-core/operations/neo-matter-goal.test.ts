import { todoWork } from '../../helpers/todo-work.ts';
import { describe, expect, test } from 'bun:test';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import {
  createNeoTodoOperations,
  type NeoTodoControls,
} from '../../../../src/lib/neo/todo-operations.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import type { NeoInputReads } from '../../../../src/lib/neo/input-matter.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createTodoCheckPacks } from '../../helpers/todo-check-packs.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';

const conversationId = 'a7c1d1de-49a4-4f0e-9a3f-2f6f2a0d8f11';
const session = `neo:${conversationId}`;
const owner: OperationCaller = { source: 'mcp', sessionId: session, role: 'neo' };
const goal = 'The launch page is live';

type Result = {
  ok: boolean;
  reason?: string;
  todo?: { id: string; askId: string };
  proposal?: { questionId: string };
};

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const inputs = new Map<string, NeoConversationAsk>();
  const human = (words: string) => {
    const id = crypto.randomUUID();
    inputs.set(id, {
      conversationId,
      requestId: id,
      askOrigin: { sessionId: session, messageId: id },
      content: words,
      sequence: inputs.size + 1,
      createdAt: new Date(0).toISOString(),
    });
    return id;
  };
  const reads: NeoInputReads = {
    input: (_caller, id) => inputs.get(id) ?? null,
    publication: () => null,
  };
  const controls = {
    resolveTarget: async (ref) => ({ value: ref }),
    advance: () => advance(),
  } as NeoTodoControls;
  let advance = async () => {};
  let meanwhile = async () => {};
  let atCardWrite = () => {};
  const settleAtCardWrite = () => {
    atCardWrite = () => db.exec("UPDATE neo_matters SET status = 'done'");
  };
  const beforeCardWrite = (run: () => Promise<unknown>) => {
    meanwhile = async () => {
      await run();
    };
  };
  const failAdvance = () => {
    advance = async () => {
      throw new Error('worker start failed');
    };
  };
  const ops = [
    ...createNeoTodoOperations(
      store,
      sessions,
      controls,
      () => createTodoCheckPacks(db),
      () => null,
      undefined,
      reads
    ),
    ...createNeoMatterRecordOperations(
      store,
      sessions,
      controls,
      () => null,
      () => true,
      () => [],
      () => [],
      undefined,
      { gateway: gatewayFor(db), changed: () => {} }
    ),
    ...createNeoQuestionOperations(
      store,
      async () => {},
      undefined,
      undefined,
      undefined,
      async () => {
        await meanwhile();
        return null;
      },
      undefined,
      undefined,
      reads,
      undefined,
      undefined,
      () => {
        atCardWrite();
        return undefined;
      }
    ),
  ];
  const call = async (name: string, input: Record<string, unknown>) => {
    const op = ops.find((entry) => entry.name === name)!;
    return (await op.execute(op.inputSchema.parse(input), owner)) as Result;
  };
  const add = (input: Record<string, unknown>) =>
    call('neo.todo.add', {
      ...todoWork,
      title: `Step ${crypto.randomUUID().slice(0, 4)}`,
      instruction: 'Do the step.',
      check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'q' } },
      plan: false,
      after: [],
      ...input,
    });
  const propose = (input: Record<string, unknown>) =>
    call('neo.matter.propose', {
      title: 'Launch page',
      request: 'Launch the page?',
      sourcePlan: null,
      ...input,
    });
  const ask = (input: Record<string, unknown>) =>
    call('neo.question.ask', {
      kind: 'choice',
      text: 'Which page?',
      options: ['Landing', 'Docs'],
      retireWhen: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'q' } },
      sourcePlan: 'https://example.com/plan',
      ...input,
    });
  const goals = () => store.listOpenMatters().map((matter) => matter.doneWhen ?? null);
  const accept = (questionId: string) =>
    store.answerQuestion(store.getQuestion(questionId)!, 'yes', 'button', 2);
  return {
    db,
    store,
    human,
    add,
    ask,
    propose,
    goals,
    accept,
    failAdvance,
    beforeCardWrite,
    settleAtCardWrite,
  };
}

describe('the goal of a new matter', () => {
  test('neo.todo.add that opens a matter must say goal', async () => {
    const f = setup();
    const refused = await f.add({ input: f.human('Launch it'), sourcePlan: null });
    expect(refused.reason).toStartWith('goal_required:');
    expect(f.goals()).toEqual([]);
    f.db.close();
  });

  test('a goal string is stored on the matter and false stores none', async () => {
    const f = setup();
    await f.add({ input: f.human('Launch it'), sourcePlan: null, goal });
    await f.add({ input: f.human('Rename a file'), sourcePlan: null, goal: false });
    expect(f.goals().sort()).toEqual([goal, null].sort());
    f.db.close();
  });

  test('a refused todo leaves no goal and the same goal can be sent again', async () => {
    const f = setup();
    const input = f.human('Launch it');
    const refused = await f.add({ input, sourcePlan: null, goal, after: ['missing'] });
    expect(refused.ok).toBe(false);
    expect(f.goals()).toEqual([null]);
    expect((await f.add({ input })).reason).toStartWith('goal_required:');
    expect((await f.add({ input, goal })).ok).toBe(true);
    expect(f.goals()).toEqual([goal]);
    f.db.close();
  });

  test('the goal is saved with the todo even when starting the worker fails', async () => {
    const f = setup();
    f.failAdvance();
    await expect(
      f.add({
        input: f.human('Launch it'),
        sourcePlan: null,
        goal,
        target: { verb: 'start', adapter: 'hyperneo' },
      })
    ).rejects.toThrow('worker start failed');
    expect(f.goals()).toEqual([goal]);
    f.db.close();
  });

  test('of two calls opening one matter, a different goal is refused', async () => {
    const f = setup();
    const input = f.human('Launch it');
    const results = await Promise.all(
      [goal, 'Other'].map((each) => f.add({ input, sourcePlan: null, goal: each }))
    );
    const won = results[0].ok ? goal : 'Other';
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)!.reason).toStartWith('goal_taken:');
    expect(f.goals()).toEqual([won]);
    f.db.close();
  });

  test('two calls opening one matter with the same goal both land', async () => {
    const f = setup();
    const input = f.human('Launch it');
    const results = await Promise.all([1, 2].map(() => f.add({ input, sourcePlan: null, goal })));
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(f.goals()).toEqual([goal]);
    f.db.close();
  });

  test('a question racing a todo cannot replace its goal', async () => {
    const f = setup();
    const input = f.human('Launch it');
    f.beforeCardWrite(() => f.add({ input, goal, plan: true }));
    const asked = await f.ask({ input, goal: 'Other' });
    expect(asked.reason).toStartWith('goal_taken:');
    expect(f.goals()).toEqual([goal]);
    f.db.close();
  });

  test('a question on a matter settled meanwhile opens no card', async () => {
    const f = setup();
    f.settleAtCardWrite();
    const asked = await f.ask({ input: f.human('Launch it'), goal });
    expect(asked.reason).toStartWith('ask_settled:');
    expect(f.db.prepare('SELECT count(*) AS n FROM neo_questions').get()).toEqual({ n: 0 });
    f.db.close();
  });

  test('a question that opens a matter saves its goal with the card', async () => {
    const f = setup();
    expect(await f.ask({ input: f.human('Launch it'), goal })).toMatchObject({ ok: true });
    expect(f.goals()).toEqual([goal]);
    f.db.close();
  });

  test('the proposal card shows the goal the human approves', async () => {
    const f = setup();
    const proposed = await f.propose({ goal });
    expect(f.store.getQuestion(proposed.proposal!.questionId)!.text).toContain(
      `Goal, done when: ${goal}`
    );
    f.db.close();
  });

  test('joining a matter needs no goal and refuses a new one', async () => {
    const f = setup();
    const input = f.human('Launch it');
    const first = await f.add({ input, sourcePlan: null, goal });
    expect((await f.add({ input })).todo?.askId).toBe(first.todo!.askId);
    expect((await f.add({ input, goal: 'Other' })).reason).toStartWith('goal_unused:');
    expect(f.goals()).toEqual([goal]);
    f.db.close();
  });

  test('a proposal must say goal and the approved matter carries it', async () => {
    const f = setup();
    expect((await f.propose({})).reason).toStartWith('goal_required:');
    const proposed = await f.propose({ goal });
    expect((await f.propose({ goal: false })).reason).toStartWith('goal_fixed:');
    f.accept(proposed.proposal!.questionId);
    expect(f.goals()).toEqual([goal]);
    const [opened] = f.store.listOpenMatters();
    expect((await f.add({ askId: opened.id, goal: 'Other' })).reason).toStartWith('goal_unused:');
    f.db.close();
  });

  test('a proposal stored before goals existed can still be approved', async () => {
    const f = setup();
    const proposed = await f.propose({ goal: false });
    f.accept(proposed.proposal!.questionId);
    expect(f.goals()).toEqual([null]);
    f.db.close();
  });
});
