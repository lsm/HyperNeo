import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import { createNeoQuestionAnswerDelivery } from '../../../../src/lib/neo/question-answer-delivery.ts';
import {
  createNeoSessionArchiveOperation,
  NEO_TODO_RELEASE_PRINCIPAL,
} from '../../../../src/lib/neo/session-archive-operation.ts';
import { driverWorkCaller } from '../../../../src/lib/neo/driver-work.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import type { ArchiveAdmission, WorkRef } from '../../../../src/lib/drivers/types.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';

const neo: OperationCaller = { source: 'mcp', sessionId: 'root', role: 'neo' };
const first = { adapter: 'test', id: 'goal-round' };
const second = { adapter: 'test', id: 'ui-session' };
const titles: Record<string, string> = {
  'goal-round': 'Nightly round',
  'ui-session': 'Old UI chat',
  fix: 'Fix',
  'fix-loader': 'Fix the loader',
};
const text = 'Archive these finished sessions?\n- Nightly round\n- Old UI chat';
const titleOf = (id: string) =>
  titles[id] ??
  (id.startsWith('untitled-')
    ? 'Untitled'
    : id.startsWith('round-')
      ? `Goal round ${id.slice(6)} of the nightly check`
      : null);

let db: Awaited<ReturnType<typeof createTestDb>>;
let store: NeoAskTodoRepository;
const archive = mock(
  async (_ref: WorkRef, admit: ArchiveAdmission) =>
    admit() ?? { ok: true as const, value: { archived: true } }
);
const registry = () =>
  createOperationRegistry([
    createNeoSessionArchiveOperation({
      db,
      daemonName: 'here',
      remote: {
        list: () => [],
        invoke: async () => ({ ok: true, value: { archived: true } }),
      },
      adapters: () => [
        {
          id: 'test',
          capabilities: ['find', 'archive'],
          find: () => [],
          archive,
        },
      ],
    }),
    ...createNeoQuestionOperations(
      store,
      async () => {},
      () => false,
      () => null,
      async (ref) =>
        ref.id === 'deleted'
          ? null
          : {
              ...ref,
              name: titleOf(ref.id),
              label: `Test · ${titleOf(ref.id) ?? ref.id}`,
              provider: 'Test',
              link: null,
            }
    ),
  ]);
const call = async (name: string, input: unknown, caller: OperationCaller = neo) => {
  const outcome = await invokeOperation(registry(), name, input, caller);
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  return outcome.value as {
    ok: boolean;
    reason?: string;
    question?: { id: string };
  };
};
const ask = (input: Record<string, unknown> = {}) =>
  call('neo.question.ask', {
    retireWhen: pendingTodoCheck,
    askId: 'cleanup',
    kind: 'choice',
    text,
    options: ['Archive them'],
    archive: { refs: [first, second] },
    ...input,
  });
const answer = (questionId: string, picked: string, by: 'button' | 'chat' = 'button') =>
  store.answerQuestion(store.getQuestion(questionId)!, picked, by, Date.now());
const liveTodo = (target: WorkRef) => {
  db.getDatabase().exec(`INSERT INTO neo_asks (id, session_id, title, request, status, created_at, updated_at)
    VALUES ('busy', 'root', 'Ship', 'Ship it', 'open', 1, 1);
  INSERT INTO neo_todos (id, ask_id, position, title, done_when, state, created_at, updated_at)
    VALUES ('todo', 'busy', 0, 'Fix the loader', 'Merged', 'doing', 1, 1)`);
  db.getDatabase()
    .prepare('INSERT INTO neo_todo_sessions (todo_id, target, ref) VALUES (?, ?, ?)')
    .run('todo', JSON.stringify({ verb: 'send', ref: target }), JSON.stringify(target));
};

beforeEach(async () => {
  db = await createTestDb();
  await db.createSession(createTestSession('root'));
  new NeoRepository(db.getDatabase()).reserveBinding({
    sessionId: 'root',
    kind: 'neo',
    projectId: null,
  });
  store = new NeoAskTodoRepository(db.getDatabase());
  store.openAsk({
    id: 'cleanup',
    sessionId: 'root',
    projectId: null,
    originMessageId: null,
    title: 'Clean up old sessions',
    request: 'Archive the old sessions',
    createdAt: 1,
  });
  archive.mockClear();
});
afterEach(() => db.close());

describe('Neo archive cards', () => {
  test.each([
    ['a listed title is missing from the text', { text: 'Archive Nightly round?' }],
    ['the card has more than one option', { options: ['Archive them', 'Keep them'] }],
    ['a ref is on another daemon', { archive: { refs: [{ ...first, daemon: 'remote' }] } }],
  ])('refuses to ask when %s', async (_case, input) => {
    expect(await ask(input)).toMatchObject({ ok: false });
    expect(store.listQuestions('cleanup')).toHaveLength(0);
  });

  test('needs each title on its own line, not inside another title', async () => {
    expect(
      await ask({
        text: 'Archive these?\n- Fix the loader',
        archive: {
          refs: [
            { adapter: 'test', id: 'fix' },
            { adapter: 'test', id: 'fix-loader' },
          ],
        },
      })
    ).toMatchObject({ ok: false, reason: expect.stringContaining('archive_body') });
    expect(store.listQuestions('cleanup')).toHaveLength(0);
  });

  test('needs one shown title for each listed session that shares it', async () => {
    const copies = [1, 2].map((n) => ({ adapter: 'test', id: `untitled-${n}` }));
    expect(
      await ask({ text: 'Archive these?\n- Untitled', archive: { refs: copies } })
    ).toMatchObject({ ok: false, reason: expect.stringContaining('archive_body') });
    expect(
      await ask({ text: 'Archive these?\n- Untitled\n- Untitled', archive: { refs: copies } })
    ).toMatchObject({ ok: true });
  });

  test('accepts fifty titles listed in the card document', async () => {
    const refs = Array.from({ length: 50 }, (_, n) => ({ adapter: 'test', id: `round-${n}` }));
    expect(
      await ask({
        text: 'Archive the 50 finished goal rounds listed below?',
        document: refs
          .map((ref) => `- Goal round ${ref.id.slice(6)} of the nightly check`)
          .join('\n'),
        archive: { refs },
      })
    ).toMatchObject({ ok: true });
  });

  test('names a listed session it cannot read instead of asking for its title', async () => {
    expect(
      await ask({ archive: { refs: [first, { adapter: 'test', id: 'deleted' }] } })
    ).toMatchObject({ ok: false, reason: expect.stringContaining('source_session_unavailable') });
    expect(store.listQuestions('cleanup')).toHaveLength(0);
  });

  test('one button press archives sessions the daemon never started', async () => {
    const { question } = await ask();
    expect(
      await call('neo.session.archive', {
        ref: first,
        questionId: question!.id,
      })
    ).toMatchObject({ ok: false, reason: 'not_started_by_us' });
    answer(question!.id, 'Archive them');
    liveTodo(second);
    const tell = mock(async (..._args: unknown[]) => {});
    const deliver = createNeoQuestionAnswerDelivery(
      store,
      new NeoTodoSessionRepository(db.getDatabase()),
      (caller, name, input) => invokeOperation(registry(), name, input, caller),
      tell as never,
      (async () => {}) as never,
      (error) => {
        throw error;
      }
    );
    await deliver();
    await deliver(question!.id);
    expect(archive.mock.calls.map(([ref]) => ref.id)).toEqual(['goal-round']);
    expect(tell).toHaveBeenCalledTimes(1);
    const summary = String(tell.mock.calls[0][2]);
    expect(summary).toContain('test:goal-round: archived');
    expect(summary).toContain('test:ui-session: refused (live_todo');
    expect(
      await call(
        'neo.session.archive',
        { ref: first, questionId: question!.id },
        driverWorkCaller({ originSessionId: 'root' })
      )
    ).toMatchObject({ ok: false });
    expect(archive).toHaveBeenCalledTimes(1);
  });

  test('tells Neo again when the first summary could not be delivered', async () => {
    const { question } = await ask();
    answer(question!.id, 'Archive them');
    const tell = mock(async (..._args: unknown[]) => {});
    tell.mockImplementationOnce(async () => {
      throw new Error('mailbox offline');
    });
    const deliver = createNeoQuestionAnswerDelivery(
      store,
      new NeoTodoSessionRepository(db.getDatabase()),
      (caller, name, input) => invokeOperation(registry(), name, input, caller),
      tell as never,
      (async () => {}) as never,
      () => {}
    );
    await deliver(question!.id);
    expect(store.getQuestion(question!.id)?.actionsAppliedAt).toBeFalsy();
    await deliver();
    expect(tell).toHaveBeenCalledTimes(2);
    expect(String(tell.mock.calls[1][2])).toContain('test:goal-round: archived');
    expect(store.getQuestion(question!.id)?.actionsAppliedAt).toBeTruthy();
  });

  test.each([
    ['a chat remark', 'wait, keep the nightly one'],
    ['a chat reply picking the option', 'Archive them'],
  ])('%s on the card archives nothing', async (_case, words) => {
    const { question } = await ask();
    answer(question!.id, words, 'chat');
    const deliver = createNeoQuestionAnswerDelivery(
      store,
      new NeoTodoSessionRepository(db.getDatabase()),
      (caller, name, input) => invokeOperation(registry(), name, input, caller),
      (async () => {}) as never,
      (async () => {}) as never,
      (error) => {
        throw error;
      }
    );
    await deliver(question!.id);
    expect(
      await call(
        'neo.session.archive',
        { ref: first, questionId: question!.id },
        driverWorkCaller({ originSessionId: 'root' })
      )
    ).toMatchObject({ ok: false });
    expect(archive).not.toHaveBeenCalled();
  });

  test('an approval reaches only its own refs and never the todo release', async () => {
    const { question } = await ask({
      archive: { refs: [first] },
      text: 'Archive this?\n- Nightly round',
    });
    answer(question!.id, 'Archive them');
    expect(
      await call(
        'neo.session.archive',
        { ref: second, questionId: question!.id },
        driverWorkCaller({ originSessionId: 'root' })
      )
    ).toMatchObject({ ok: false });
    expect(
      await call(
        'neo.session.archive',
        { ref: first, questionId: question!.id },
        {
          source: 'internal',
          principal: NEO_TODO_RELEASE_PRINCIPAL,
          sessionId: 'root',
        }
      )
    ).toMatchObject({ ok: false, reason: 'not_started_by_us' });
    expect(archive).not.toHaveBeenCalled();
  });
});
