import { NEO_ANSWER_JOB } from '../../../../src/storage/repositories/neo-question-answer-repository.ts';
import type { JobHandler } from '../../../../src/storage/job-queue-processor.ts';
import type { MessageHub } from '@hyperneo/shared';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { type WorkRef, WorkRefSchema } from '../../../../src/lib/drivers/types.ts';
import { createWorkerInputDelivery } from '../../../../src/lib/drivers/worker-input-delivery.ts';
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
import { remoteDaemons } from '../../../../src/lib/remote-daemons/registry.ts';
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
let deliverAnswer: JobHandler;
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
    ...createNeoOperations(service, (handler) => {
      deliverAnswer = handler;
    }),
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
  service.todos.openMatter({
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
const answerCard = async (questionId: string, answer: string | string[]) => {
  const result = await invoke('neo.question.answer', { questionId, answer }, human);
  const jobs = db.getJobQueueRepo();
  const [job] = jobs.dequeue(NEO_ANSWER_JOB);
  await deliverAnswer(job);
  jobs.complete(job.id);
  return result;
};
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

async function relay(beforeCard?: () => Promise<void>) {
  addStep(true);
  workerStatus = 'done';
  expect(
    await stageNeoWorkerQuestion(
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
      async () => {
        throw new Error('No desktop action');
      },
      () => {}
    )
  ).toEqual({ ok: true });
  expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
  await beforeCard?.();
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
  expect(await readTodo()).toMatchObject({
    value: { todo: { state: 'blocked', blockedBy: 'waiting' } },
  });
  expect(received).toEqual([]);

  expect(await answerCard(questionId, ['Staging'])).toMatchObject({
    value: { ok: true, question: { state: 'answered', answer: ['Staging'] } },
  });

  expect(received).toEqual([
    { ref: worker, message: expect.stringContaining('The human pressed Staging on the card') },
  ]);
  expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
});

test.each([false, true])(
  'the last card releases the step in its transaction (started %s)',
  async (started) => {
    addStep(started);
    const first = openCard('first');
    const second = openCard('second');
    expect(await readTodo()).toMatchObject({
      value: { todo: { state: 'blocked', blockedBy: 'waiting' } },
    });

    service.todos.answerQuestion(first, 'Yes', 'button', Date.now());
    expect(await readTodo()).toMatchObject({
      value: { todo: { state: 'blocked', blockedBy: 'waiting' } },
    });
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

test.each(['failure', 'check', 'environment', 'stalled', 'worker'] as const)(
  'a card prevents start or nudge while the step is blocked by %s',
  async (blockedBy) => {
    addStep(true);
    workerStatus = 'done';
    service.todos.updateTodo(
      service.todos.getTodo(todoId)!,
      { state: 'blocked', blockedBy },
      Date.now()
    );
    openCard('covers-blocker');
    expect(await service.todoRunner.start(todoId)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('question_open'),
    });
    await service.todoRunner.refresh((_message, error) => {
      throw error;
    });
    expect(await readTodo()).toMatchObject({ value: { todo: { state: 'blocked', blockedBy } } });
    expect(received).toEqual([]);
  }
);

test('a started step under a card still reserves its assigned worker', async () => {
  const questionId = await relay();
  workerStatus = 'running';
  const other = service.todos.addTodo(
    'other-step',
    'ask',
    {
      title: 'Announce',
      instruction: 'Announce the release.',
      doneWhen: 'Announced',
      approvedAt: 1,
      check: null,
      named: null,
    },
    3
  );
  service.todoSessions.create(other.id, { verb: 'send', ref: worker });
  await service.todoRunner.advance();
  expect(await readCard(questionId)).toMatchObject({ value: { question: { state: 'open' } } });
  expect(service.todos.getTodo(other.id)).toMatchObject({ state: 'todo', startedAt: null });
  expect(received).toEqual([]);
});

async function startSeparateWait(wait: 'hold' | 'condition') {
  if (wait === 'hold') {
    expect(await invoke('neo.todo.hold', { todoId, reason: 'After review.' }, human)).toMatchObject(
      { value: { ok: true } }
    );
    return;
  }
  const review = service.todos.addTodo(
    'review',
    'ask',
    {
      title: 'Review the release',
      instruction: 'Review it.',
      doneWhen: 'Reviewed',
      check: null,
      named: null,
    },
    3
  );
  expect(
    await invoke('neo.todo.wait', {
      todoId,
      reason: 'After review.',
      until: { pack: 'core', kind: 'todo_done', params: { todoId: review.id } },
    })
  ).toMatchObject({ value: { ok: true } });
}

async function endSeparateWait(wait: 'hold' | 'condition') {
  if (wait === 'hold') {
    expect(await invoke('neo.todo.hold', { todoId, reason: null }, human)).toMatchObject({
      value: { ok: true },
    });
    return;
  }
  const review = service.todos.getTodo('review')!;
  const now = Date.now();
  service.todos.updateTodo(review, { state: 'done', finishedAt: now }, now);
  await service.todoRunner.refresh((_message, error) => {
    throw error;
  });
}

test.each(['hold', 'condition'] as const)(
  'ending a %s leaves an open card in charge of the step',
  async (wait) => {
    const questionId = await relay(() => startSeparateWait(wait));
    await endSeparateWait(wait);
    const queueItem = (step: string) => ({
      value: {
        humanQueue: {
          items: expect.arrayContaining([
            {
              step,
              questionId,
              askId: 'ask',
              text: questionText,
              todos: [{ id: todoId, title: 'Deploy' }],
            },
          ]),
        },
      },
    });
    expect(service.todos.getTodo(todoId)).toMatchObject(cardWait);
    expect(await invoke('neo.snapshot', {}, human)).toMatchObject(queueItem('you'));
    await invoke(
      'neo.question.hold',
      { questionId, held: true, requestId: crypto.randomUUID() },
      human
    );
    expect(service.todos.getTodo(todoId)).toMatchObject(cardWait);
    expect(await invoke('neo.snapshot', {}, human)).toMatchObject(queueItem('held'));
  }
);

test.each(
  (['button', 'chat'] as const).flatMap((source) =>
    (['card', 'hold', 'condition'] as const).map((wait) => ({ source, wait }))
  )
)('$wait defers the worker answer given by $source', async ({ source, wait }) => {
  const questionId = await relay(wait === 'card' ? undefined : () => startSeparateWait(wait));
  const other = wait === 'card' ? openCard('other') : null;
  if (source === 'button') await answerCard(questionId, ['Staging']);
  else {
    const messageId = crypto.randomUUID();
    const words = 'Staging';
    expect(
      await invoke(
        'neo.message.send',
        {
          sessionId,
          requestId: messageId,
          content: words,
          replyTo: { kind: 'question', id: questionId },
        },
        human
      )
    ).toMatchObject({ value: { ok: true } });
    expect(await invoke('neo.question.recordReply', { questionId, messageId })).toMatchObject({
      value: { ok: true, answer: words, words },
    });
  }
  expect(await readCard(questionId)).toMatchObject({
    value: { question: { state: 'answered' }, answerDelivery: [{ state: 'pending' }] },
  });
  expect(await readTodo()).toMatchObject({
    value: { todo: { state: 'blocked', blockedBy: wait === 'hold' ? 'held' : 'waiting' } },
  });
  expect(received).toEqual([]);

  await service.deliverQuestionAnswers();
  expect(received).toEqual([]);
  if (other) await answerCard(other.id, 'Yes');
  if (wait !== 'card') await endSeparateWait(wait);
  await service.deliverQuestionAnswers();
  expect(received).toEqual([{ ref: worker, message: expect.stringContaining('Staging') }]);
  expect(await readCard(questionId)).toMatchObject({
    value: { answerDelivery: [{ state: 'accepted' }] },
  });
});

test('Neo records a quoted reply, delivers the human’s words and resumes the step', async () => {
  const questionId = await relay();
  const messageId = crypto.randomUUID();
  const words = 'Use staging and keep the previous release available.';
  expect(
    await invoke(
      'neo.message.send',
      {
        sessionId,
        requestId: messageId,
        content: words,
        replyTo: { kind: 'question', id: questionId },
      },
      human
    )
  ).toMatchObject({ value: { ok: true } });
  expect(await readCard(questionId)).toMatchObject({ value: { question: { state: 'open' } } });
  expect(received).toEqual([]);
  expect(await invoke('neo.question.recordReply', { questionId, messageId })).toMatchObject({
    value: { ok: true, answer: words, words },
  });
  expect(await readCard(questionId)).toMatchObject({
    value: {
      question: { state: 'answered', answer: words },
      answerDelivery: [{ answeredBy: 'chat', state: 'accepted' }],
    },
  });
  expect(received).toEqual([
    { ref: worker, message: expect.stringContaining(`The human replied in chat`) },
  ]);
  expect(received[0]?.message).toContain(words);
  expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
});

test('neo.todo.continue sends the worker on and retires its unanswered card', async () => {
  const questionId = await relay();
  const message = 'Use the destination specified in the release plan.';
  expect(
    await invoke(
      'neo.message.send',
      {
        sessionId,
        requestId: crypto.randomUUID(),
        content: message,
      },
      human
    )
  ).toMatchObject({ value: { ok: true } });
  expect(await readCard(questionId)).toMatchObject({ value: { question: { state: 'open' } } });
  expect(service.todos.getTodo(todoId)).toMatchObject(cardWait);
  expect(received).toEqual([]);
  expect(await invoke('neo.todo.continue', { todoId, message })).toMatchObject({
    value: { ok: true, records: [expect.stringContaining('queued:')] },
  });
  expect(received).toEqual([]);
  expect(await readCard(questionId)).toMatchObject({ value: { question: { state: 'open' } } });
  expect(service.todos.getTodo(todoId)).toMatchObject(cardWait);

  const delivery = createWorkerInputDelivery(
    db.getDatabase(),
    {
      adapters: () => [],
      daemonName: 'origin',
      remote: {
        list: () => [{ daemonId: worker.daemon }],
        invoke: async (host, name, input) => {
          expect(host).toBe(worker.daemon);
          const result = await invokeOperation(registry, name, input, { source: 'rpc' });
          if (result.kind !== 'completed') throw new Error(result.message);
          return result.value;
        },
      },
    },
    async (_id, detail) => {
      throw new Error(detail);
    }
  );
  const [job] = db.getJobQueueRepo().dequeue('worker_input', 1);
  expect(await delivery.run(job)).toMatchObject({ inputId: job.payload.inputId });
  expect(received).toEqual([
    { ref: { adapter: worker.adapter, id: worker.id }, message: expect.stringContaining(message) },
  ]);
  expect(await readCard(questionId)).toMatchObject({
    value: { question: { state: 'retired', answer: null } },
  });
  expect(await readTodo()).toMatchObject({ value: { todo: { state: 'doing' } } });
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

  const peer = spyOn(remoteDaemons, 'invoke').mockResolvedValue({ action: 'send' });
  try {
    expect(await answerCard(card.id, 'The next release')).toMatchObject({
      value: { ok: true, question: { state: 'answered' } },
    });
    expect(peer).toHaveBeenCalledWith(
      worker.daemon,
      'work.prepareSend',
      expect.objectContaining({ sameMatter: false }),
      expect.anything()
    );
  } finally {
    peer.mockRestore();
  }

  expect(received).toEqual([
    { ref: worker, message: expect.stringContaining('Deploy the release.') },
  ]);
  expect(await readTodo()).toMatchObject({
    value: { todo: { state: 'doing', startedAt: expect.any(Number) } },
  });
});

test('tells the worker when a one-card delete cannot prove its list row', async () => {
  addStep(true);
  const call = {
    tool: 'click',
    args: { pid: 42, window_id: 7, element_token: 's00000005:1', ui_tree_revision: 5 },
  };
  const target = { role: 'AXButton', label: 'DELETE', at: [1, 2, 3, 4], scroll_path: [] };
  const stage = (snapshot: object) =>
    stageNeoWorkerQuestion(
      service.todos,
      service.todoSessions,
      worker,
      {
        todoId,
        kind: 'blocked',
        title: 'Delete vehicle ABC123?',
        options: ['Approve', 'Decline'],
        language: 'en',
        report: 'Ready to delete the vehicle.',
        action: {
          kind: 'delete',
          app: 'com.example.browser',
          summary: 'Delete vehicle ABC123',
          call,
          confirm: {
            item: 'ABC123',
            texts: ['Delete vehicle ABC123?'],
            buttons: ['NO', 'YES'],
            press: 'YES',
          },
        },
      },
      'en',
      async () => ({ snapshot: snapshot as never }),
      () => {}
    );
  const unproved = await stage({ window: 'Vehicles', target, rows: [] });
  expect(unproved).toMatchObject({ ok: false });
  expect(unproved.ok || unproved.reason).toStartWith('delete_row_unverified:');
  expect(
    await stage({
      window: 'Vehicles',
      target,
      rows: [],
      deleteItem: { role: 'AXGroup', dialogs: [] },
    })
  ).toEqual({ ok: true });
});
