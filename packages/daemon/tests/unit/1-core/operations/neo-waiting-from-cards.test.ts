import type { MessageHub } from '@hyperneo/shared';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { type WorkRef, WorkRefSchema } from '../../../../src/lib/drivers/types.ts';
import {
  type DaemonInternalEventMap,
  InternalEventBus,
} from '../../../../src/lib/internal-event-bus.ts';
import { stageNeoWorkerQuestion } from '../../../../src/lib/neo/question-operations.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  defineOperation,
} from '../../../../src/lib/operations/registry.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';
import { createNeoOperations, createNeoService } from '../../helpers/neo-service.ts';

const sessionId = 'neo:10000000-0000-4000-8000-000000000001';
const neo = { source: 'mcp', role: 'neo', sessionId } as const;
const human = { source: 'rpc', principal: 'local' } as const;
const worker = { adapter: 'hyperneo', id: 'worker', daemon: 'synthetic-peer' };
const todoId = 'deploy';
const questionText = 'Which environment should the worker deploy to?';
const options = ['Staging', 'Production'];

let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
let registry: ReturnType<typeof createOperationRegistry>;
let received: { ref: WorkRef; message: string }[];
let workerStatus: 'done' | 'running' | 'stopped';

beforeEach(async () => {
  db = await createTestDb();
  await db.createSession(createTestSession(sessionId));
  db.updateGlobalSettings({ language: 'en' });
  received = [];
  workerStatus = 'done';
  const inputSchema = z.object({ ref: WorkRefSchema });
  const boundary = {
    description: 'Synthetic worker',
    inputSchema,
    resultSchema: z.unknown(),
  };
  service = createNeoService(
    db,
    { getOperationRegistry: () => registry } as SessionManager,
    { event: () => {} } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  registry = createOperationRegistry([
    ...createNeoOperations(service),
    defineOperation({
      ...boundary,
      name: 'work.status',
      execute: async ({ ref }) => ({
        ok: true,
        value: {
          ref,
          title: 'Deployment worker',
          status: workerStatus,
          lastActivityAt: 1,
          place: {
            machine: 'Synthetic peer',
            name: 'Deploy',
            folder: '/synthetic/deploy',
            remotes: ['https://example.com/deploy.git'],
          },
        },
      }),
    }),
    defineOperation({
      ...boundary,
      name: 'work.send',
      inputSchema: inputSchema.extend({ message: z.string() }),
      execute: async ({ ref, message }) => {
        received.push({ ref, message });
        workerStatus = 'running';
        return { ok: true, value: { delivered: true } };
      },
    }),
    defineOperation({
      ...boundary,
      name: 'work.stop',
      execute: async () => {
        workerStatus = 'stopped';
        return { ok: true, value: { delivered: true } };
      },
    }),
  ]);
  service.repo.reserveBinding({ sessionId, projectId: null, kind: 'neo' });
  service.todos.openAsk({
    id: 'ask',
    title: 'Deploy the release',
    request: 'Deploy the release',
    sessionId,
    projectId: null,
    originMessageId: null,
    createdAt: 1,
  });
});

afterEach(async () => {
  service.dispose();
  await db.close();
});

const invoke = (name: string, input: unknown, caller: typeof neo | typeof human = neo) =>
  invokeOperation(registry, name, input, caller);
const readTodo = () => invoke('neo.todo.read', { todoId });
const readCard = (questionId: string) => invoke('neo.question.get', { questionId }, human);
const answerCard = (questionId: string, answer: string | string[]) =>
  invoke('neo.question.answer', { questionId, answer }, human);
const cardWait = { state: 'blocked', blockedBy: 'waiting', wait: { since: expect.any(Number) } };

function openCard(id: string) {
  return service.todos.askQuestion(
    id,
    'ask',
    {
      text: `Answer ${id}?`,
      kind: 'reply',
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todos: [todoId],
    },
    Date.now()
  );
}

function addStep(started = false) {
  const todo = service.todos.addTodo(
    todoId,
    'ask',
    {
      title: 'Deploy',
      instruction: 'Deploy the release.',
      doneWhen: 'Release deployed',
      approvedAt: 1,
      check: null,
      named: null,
    },
    1
  );
  service.todoSessions.create(todo.id, { verb: 'send', ref: worker });
  if (started) {
    service.todoSessions.recordRef(todo.id, worker, 2);
    service.todos.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
    workerStatus = 'running';
  }
}

async function relay() {
  addStep(true);
  workerStatus = 'done';
  expect(
    stageNeoWorkerQuestion(
      service.todos,
      service.todoSessions,
      worker,
      {
        todoId,
        kind: 'blocked',
        title: questionText,
        options,
        language: 'en',
        report: 'The deployment needs a destination.',
      },
      'en',
      () => {}
    )
  ).toEqual({ ok: true });
  expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
  const result = await invoke('neo.question.ask', {
    kind: 'relay',
    todoId,
    text: questionText,
    options,
  });
  expect(result).toMatchObject({
    kind: 'completed',
    value: { ok: true, question: { state: 'open', options, todoId } },
  });
  if (result.kind !== 'completed') throw new Error('Relay did not complete');
  return z.object({ question: z.object({ id: z.string() }) }).parse(result.value).question.id;
}

test('the button answer on a relayed worker question reaches the worker and resumes the step', async () => {
  const questionId = await relay();
  expect(await readTodo()).toMatchObject({ value: { todo: cardWait } });
  expect(received).toEqual([]);

  expect(await answerCard(questionId, ['Staging'])).toMatchObject({
    value: { ok: true, question: { state: 'answered', answer: ['Staging'] } },
  });

  expect(received).toEqual([{ ref: worker, message: expect.stringContaining('Staging') }]);
  expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
});

test.each([false, true])(
  'the last card releases the step in its transaction (started %s)',
  async (started) => {
    addStep(started);
    const first = openCard('first');
    const second = openCard('second');
    expect(await readTodo()).toMatchObject({ value: { todo: cardWait } });

    service.todos.answerQuestion(first, 'Yes', 'button', Date.now());
    expect(await readTodo()).toMatchObject({ value: { todo: cardWait } });
    service.todos.retireQuestion(second, 'No longer needed', null, Date.now());
    expect(await readTodo()).toMatchObject({
      value: { todo: { state: started ? 'doing' : 'todo', blockedBy: null } },
    });
  }
);

test('a failed card transaction rolls back both the card and its wait', async () => {
  addStep(true);
  expect(() =>
    service.todos.inTransaction(() => {
      openCard('rolled-back');
      expect(service.todos.getTodo(todoId)).toMatchObject(cardWait);
      throw new Error('abort card transaction');
    })
  ).toThrow('abort card transaction');
  expect(service.todos.getQuestion('rolled-back')).toBeNull();
  expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
});

test.each(['button', 'chat'] as const)(
  'another card defers the worker answer given by %s',
  async (source) => {
    const questionId = await relay();
    const other = openCard('other');
    const delivery = spyOn(service, 'deliverQuestionAnswers');
    try {
      if (source === 'button') await answerCard(questionId, ['Staging']);
      else
        await invoke(
          'neo.message.send',
          {
            sessionId,
            requestId: crypto.randomUUID(),
            content: 'Staging',
            replyTo: { kind: 'question', id: questionId },
          },
          human
        );
      await Promise.all(delivery.mock.results.map(({ value }) => value));
      expect(await readCard(questionId)).toMatchObject({
        value: { question: { state: 'answered' }, answerDelivery: [{ state: 'pending' }] },
      });
      expect(await readTodo()).toMatchObject({ value: { todo: cardWait } });
      expect(received).toEqual([]);

      await answerCard(other.id, 'Yes');
      await service.deliverQuestionAnswers();
      expect(received).toEqual([{ ref: worker, message: expect.stringContaining('Staging') }]);
      expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
    } finally {
      delivery.mockRestore();
    }
  }
);

test('chat quoting a relayed question sends the human’s words to the worker and resumes the step', async () => {
  const questionId = await relay();
  const delivery = spyOn(service, 'deliverQuestionAnswers');
  try {
    const words = 'Use staging and keep the previous release available.';
    expect(
      await invoke(
        'neo.message.send',
        {
          sessionId,
          requestId: crypto.randomUUID(),
          content: words,
          replyTo: { kind: 'question', id: questionId },
        },
        human
      )
    ).toMatchObject({ value: { ok: true } });
    await Promise.all(delivery.mock.results.map(({ value }) => value));

    expect(await readCard(questionId)).toMatchObject({
      value: {
        question: { state: 'answered', answer: words },
        answerDelivery: [{ answeredBy: 'chat', state: 'accepted' }],
      },
    });
    expect(received).toEqual([{ ref: worker, message: expect.stringContaining(words) }]);
    expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
  } finally {
    delivery.mockRestore();
  }
});

test('neo.todo.continue sends the worker on and retires its unanswered card', async () => {
  const questionId = await relay();
  const message = 'Use the destination specified in the release plan.';
  expect(await invoke('neo.todo.continue', { todoId, message })).toMatchObject({
    value: { ok: true },
  });

  expect(received).toEqual([{ ref: worker, message: expect.stringContaining(message) }]);
  expect(await readCard(questionId)).toMatchObject({
    value: { question: { state: 'retired', answer: null } },
  });
  expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
});

test.each([
  { cause: 'hold', choice: 'Start', started: false, message: 'Deploy the release.' },
  { cause: 'pause', choice: 'Resume', started: true, message: 'The human resumed this step.' },
])('$choice on a $cause card dispatches the step', async ({ cause, choice, started, message }) => {
  addStep(started);
  expect(
    await invoke('neo.todo.hold', {
      todoId,
      decision: true,
      reason: 'Wait for the release window.',
    })
  ).toMatchObject({ value: { ok: true } });
  const card = service.todos.listQuestions('ask').find((question) => question.state === 'open');
  expect(card).toMatchObject({ cause, options: [choice, 'Remove'] });
  if (started) expect(workerStatus).toBe('stopped');
  expect(received).toEqual([]);

  expect(await answerCard(card!.id, [choice])).toMatchObject({
    value: { ok: true, question: { state: 'answered' } },
  });

  expect(received).toEqual([{ ref: worker, message: expect.stringContaining(message) }]);
  expect(await readTodo()).toMatchObject({
    value: { todo: { state: 'doing', startedAt: expect.any(Number) } },
  });
});

test('an unstarted step waits for its covering card and starts after the answer', async () => {
  addStep();
  const card = service.todos.askQuestion(
    'release',
    'ask',
    {
      text: 'Which release should we deploy?',
      kind: 'reply',
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todos: [todoId],
    },
    2
  );
  await service.todoRunner.advance();
  expect(await readTodo()).toMatchObject({ value: { todo: { startedAt: null } } });
  expect(received).toEqual([]);

  expect(await answerCard(card.id, 'The next release')).toMatchObject({
    value: { ok: true, question: { state: 'answered' } },
  });

  expect(received).toEqual([
    { ref: worker, message: expect.stringContaining('Deploy the release.') },
  ]);
  expect(await readTodo()).toMatchObject({
    value: { todo: { state: 'doing', startedAt: expect.any(Number) } },
  });
});
