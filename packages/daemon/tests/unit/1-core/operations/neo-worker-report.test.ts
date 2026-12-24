import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { expect, mock, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import { z } from 'zod';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';
import { createNeoService, createNeoStepSweep } from '../../helpers/neo-service.ts';
import {
  createSendMessageOperation,
  type RemoteSendForwarder,
  type SessionSent,
} from '../../../../src/lib/messaging/message-send.ts';
import { NEO_REQUEST_REPLY, recordNeoRequestTodo } from '../../../../src/lib/neo/request-todo.ts';
import { neoTodoMutations } from '../../../../src/storage/repositories/neo-todo-mutation-commit.ts';
import {
  createOperationRegistry,
  defineOperation,
} from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { WorkRefSchema, WorkSummarySchema } from '../../../../src/lib/drivers/types.ts';
import {
  SendWorkInputSchema,
  SendWorkResultSchema,
} from '../../../../src/lib/drivers/work-operations.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { decideNeoTodoNudge } from '../../../../src/lib/neo/nudge.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expireMailboxEntries } from '../../../../src/lib/mailbox/expire.ts';
import { MAX_IMAGE_BASE64_SIZE } from '../../../../src/lib/session/message-persistence.ts';
import { vi } from 'vitest';
import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository.ts';

async function setup() {
  const db = await createTestDb();
  const ref = { adapter: 'hyperneo', id: 'worker' };
  const registry = createOperationRegistry([
    defineOperation({
      name: 'work.status',
      description: 'Synthetic worker',
      inputSchema: z.object({ ref: WorkRefSchema }),
      resultSchema: z.object({ ok: z.literal(true), value: WorkSummarySchema }),
      policy: { safetyClass: 'read' },
      execute: async () => ({
        ok: true as const,
        value: {
          ref,
          title: 'Quiet worker',
          place: { machine: 'test', name: 'Test' },
          status: 'stopped',
          lastActivityAt: 1,
        },
      }),
    }),
  ]);
  const service = createNeoService(
    db,
    { getOperationRegistry: () => registry } as unknown as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  service.repo.reserveBinding({ sessionId: 'neo', projectId: null, kind: 'neo' });
  service.todos.openMatter({
    id: 'ask',
    sessionId: 'neo',
    projectId: null,
    originMessageId: null,
    title: 'Plan',
    request: 'Plan',
    createdAt: 1,
  });
  const todo = service.todos.addTodo(
    'todo',
    'ask',
    {
      approvedAt: 1,
      title: 'Build',
      doneWhen: 'Done',
      instruction: 'Stay quiet',
      check: null,
      named: null,
    },
    1
  );
  service.todoSessions.bind(todo.id, ref, 2);
  service.todos.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
  const observed: SessionSent[] = [];
  const operation = () =>
    createSendMessageOperation(
      db.getJobQueueRepo(),
      () => 'active',
      undefined,
      undefined,
      undefined,
      async (sent) => {
        observed.push(sent);
      },
      (id) => id === 'neo',
      (...args) => service.handleWorkerQuestion(...args)
    );
  const send = (input: unknown, sender = 'worker') =>
    invokeOperation(createOperationRegistry([operation()]), 'message.send', input, {
      source: 'mcp',
      sessionId: sender,
    });
  return { db, service, send, observed };
}

const input = {
  to: 'neo',
  kind: 'blocked',
  text: 'Original blocker report',
  question: {
    todoId: 'todo',
    title: 'Choose a destination',
    options: ['Staging', 'Production'],
    language: 'en',
  },
};

test.each([
  { name: 'a report from an assigned worker', kind: 'done', sender: 'worker', matters: 1 },
  { name: 'a request from another session', kind: 'question', sender: 'stranger', matters: 2 },
])('$name is stored without a main-connection write', async ({ kind, sender, matters }) => {
  const { db, service, send } = await setup();
  try {
    const onMain = [
      vi.spyOn(db.getJobQueueRepo(), 'commitSubmissionReceipt'),
      vi.spyOn(service.todos, 'inTransaction'),
    ];
    const report = { to: 'neo', kind, text: 'The row is ready', idempotencyKey: 'same' };
    const first = await send(report, sender);
    const again = await send(report, sender);
    const writes = onMain.map((write) => write.mock.calls.length);

    expect(first).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(again).toEqual(first);
    expect(
      db
        .getDatabase()
        .prepare("SELECT key FROM message_send_receipts WHERE key LIKE 'worker-question:%'")
        .all()
    ).toHaveLength(1);
    expect(service.todos.listOpenMatters()).toHaveLength(matters);
    expect(writes).toEqual([0, 0]);
  } finally {
    service.dispose();
    db.close();
  }
});

test('oversized images are rejected by input projection before either handled or ordinary delivery', async () => {
  const { db, service, send } = await setup();
  try {
    const message = {
      type: 'user',
      message: {
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'a'.repeat(MAX_IMAGE_BASE64_SIZE + 1),
            },
          },
        ],
      },
      parent_tool_use_id: null,
    };
    for (const sessionId of ['neo', 'ordinary'])
      expect(await send({ sessionId, kind: 'blocked', message })).toMatchObject({
        kind: 'failed',
        code: 'invalid_input',
      });
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
    expect(service.todos.getTodo('todo')?.state).toBe('doing');
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
    ).toHaveLength(0);
  } finally {
    service.dispose();
    db.close();
  }
});

test.each([false, true])(
  'a consumed worker blocker stays asleep after the window only when card-bound, card-bound=%s',
  async (cardBound) => {
    const { db, service, send } = await setup();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      db.getDatabase()
        .prepare(
          "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('neo','Neo','/synthetic','2026-10-25','2026-10-25','active','{}','{}')"
        )
        .run();
      const { question: _question, ...legacy } = input;
      const report = cardBound ? input : legacy;
      const first = await send(report);
      if (first.kind !== 'completed' || first.value.kind !== 'accepted')
        throw new Error(JSON.stringify(first));
      const job = db.getJobQueueRepo().dequeue('mailbox')[0];
      await db.saveUserMessage(
        'neo',
        {
          type: 'user',
          uuid: job.payload.messageUuid as `${string}-${string}-${string}-${string}-${string}`,
          session_id: 'neo',
          parent_tool_use_id: null,
          message: { role: 'user', content: input.text },
        },
        'consumed'
      );
      db.getJobQueueRepo().complete(job.id, {});
      clock.mockReturnValue(now + 9 * 60_000);
      expect(await send(report)).toEqual(first);
      db.getJobQueueRepo().cleanup(Date.now());
      expect(await send(report)).toEqual(first);
      clock.mockReturnValue(now + 11 * 60_000);
      const woken = await send(report);
      const wakes = db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' });
      if (cardBound) {
        expect(woken).toEqual(first);
        expect(wakes).toHaveLength(0);
      } else {
        expect(woken).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
        expect(woken).not.toEqual(first);
        expect(wakes).toHaveLength(1);
      }
    } finally {
      clock.mockRestore();
      service.dispose();
      db.close();
    }
  }
);

test('a real question without a todo re-wakes Neo after the window, and an unscoped blocker re-wakes once its window passes', async () => {
  const { db, service, send } = await setup();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    db.getDatabase()
      .prepare(
        "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('neo','Neo','/synthetic','2026-10-25','2026-10-25','active','{}','{}')"
      )
      .run();
    const consume = async (result: Awaited<ReturnType<typeof send>>) => {
      if (result.kind !== 'completed') throw new Error(JSON.stringify(result));
      const value = result.value as {
        kind: string;
        messageId: `${string}-${string}-${string}-${string}-${string}`;
      };
      if (value.kind !== 'accepted') throw new Error(JSON.stringify(result));
      const job = db.getJobQueueRepo().dequeue('mailbox')[0];
      await db.saveUserMessage(
        'neo',
        {
          type: 'user',
          uuid: job.payload.messageUuid as `${string}-${string}-${string}-${string}-${string}`,
          session_id: 'neo',
          parent_tool_use_id: null,
          message: { role: 'user', content: 'synthetic' },
        },
        'consumed'
      );
      db.getJobQueueRepo().complete(job.id, {});
    };
    const question = { to: 'neo', kind: 'question', text: 'Which region should I use?' };
    const first = await send(question);
    expect(first).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    await consume(first);
    clock.mockReturnValue(now + 11 * 60_000);
    const repeated = await send(question);
    expect(repeated).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(repeated).not.toEqual(first);
    await consume(repeated);
    const { question: _question, ...legacy } = input;
    const blocker = await send(legacy);
    await consume(blocker);
    clock.mockReturnValue(now + 22 * 60_000);
    const reblocked = await send(legacy);
    expect(reblocked).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(reblocked).not.toEqual(blocker);
    await consume(reblocked);
    const changed = await send({ ...legacy, text: 'Blocked somewhere new' });
    expect(changed).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(changed).not.toEqual(reblocked);
  } finally {
    clock.mockRestore();
    service.dispose();
    db.close();
  }
});

function queuedRound(db: Awaited<ReturnType<typeof createTestDb>>) {
  return db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' });
}

test('done waits for the round and failed wakes it once for both reports', async () => {
  const { db, service, send, observed } = await setup();
  try {
    const progress = { to: 'neo', kind: 'done', text: 'Published the update.' };
    const failed = { to: 'neo', kind: 'failed', text: 'Could not run the follow-up.' };
    const first = await send(progress);
    expect(first).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(queuedRound(db)).toEqual([]);
    expect(await send(progress)).toEqual(first);
    const second = await send(failed);
    expect(second).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    const queued = queuedRound(db);
    expect(queued).toHaveLength(1);
    const round = JSON.stringify(queued[0].payload);
    expect(round).toContain('Neo attention round');
    expect(round).toContain(progress.text);
    expect(round).toContain(failed.text);
    expect(await send(failed)).toEqual(second);
    expect(queuedRound(db)).toEqual(queued);
    expect(observed.map((item) => item.reportKind)).toContain('done');
    expect(observed.map((item) => item.reportKind)).toContain('failed');
  } finally {
    service.dispose();
    db.close();
  }
});

test.each(['dead', 'expired', 'cleaned'] as const)(
  'an undelivered %s incident wake can recover without another card',
  async (mode) => {
    const { db, service, send } = await setup();
    try {
      const first = await send(input);
      const jobs = db.getJobQueueRepo();
      const old = jobs.listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })[0];
      if (mode === 'expired')
        await expireMailboxEntries({ jobQueue: jobs, now: Date.now() + 25 * 60 * 60_000 });
      else jobs.markDead(old.id, 'synthetic delivery failure');
      if (mode === 'cleaned') jobs.cleanup(Date.now() + 1);
      const recovered = await send(input);
      expect(recovered).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
      expect(recovered).not.toEqual(first);
      expect(service.todos.listQuestions('ask')).toHaveLength(0);
      expect(service.todos.getTodo('todo')?.state).toBe('doing');
      expect(jobs.listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })).toHaveLength(1);
      expect(await send(input)).toEqual(recovered);
      const second = jobs.listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })[0];
      jobs.markDead(second.id, 'second synthetic delivery failure');
      const third = await send(input);
      expect(third).not.toEqual(recovered);
      expect(jobs.listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })).toHaveLength(1);
    } finally {
      service.dispose();
      db.close();
    }
  }
);

test('handled card reports still notify the sent observer with the original report', async () => {
  const { db, service, send, observed } = await setup();
  try {
    expect(await send(input)).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(observed).toEqual([
      expect.objectContaining({ fromSession: 'worker', toSession: 'neo', text: input.text }),
    ]);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a dead ambiguous triage wake can be replaced without creating a card', async () => {
  const { db, service, send } = await setup();
  try {
    const { question: _question, ...legacy } = input;
    const first = await send(legacy);
    const jobs = db.getJobQueueRepo();
    jobs.markDead(
      jobs.listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })[0].id,
      'synthetic triage failure'
    );
    const recovered = await send(legacy);
    expect(recovered).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(recovered).not.toEqual(first);
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
    expect(jobs.listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })).toHaveLength(1);
    expect(await send(legacy)).toEqual(recovered);
  } finally {
    service.dispose();
    db.close();
  }
});

test('distinct image-only envelope reports retain their media and receive different incident receipts', async () => {
  const { db, service, send } = await setup();
  try {
    const image = (data: string) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data },
    });
    const report = (data: string) => ({
      sessionId: 'neo',
      kind: 'blocked',
      message: { type: 'user', message: { content: [image(data)] }, parent_tool_use_id: null },
    });
    const first = await send(report('aGVsbG8='));
    const second = await send(report('d29ybGQ='));
    expect(first).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(second).not.toEqual(first);
    const jobs = db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' });
    expect(jobs).toHaveLength(2);
    expect(jobs[0].payload.message).toMatchObject({
      message: { content: expect.arrayContaining([image('aGVsbG8=')]) },
    });
    expect(jobs[1].payload.message).toMatchObject({
      message: { content: expect.arrayContaining([image('d29ybGQ=')]) },
    });
    expect(await send(report('aGVsbG8='))).toEqual(first);
  } finally {
    service.dispose();
    db.close();
  }
});

test('quiet worker blockers reach Neo, not a card, with one durable wake across repeats and operation reconstruction', async () => {
  const { db, service, send } = await setup();
  try {
    const first = await send(input);
    expect(first).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
    expect(service.todos.getTodo('todo')).toMatchObject({
      state: 'doing',
      blockedBy: null,
    });
    const repeats = await Promise.all(
      Array.from({ length: 8 }, () => send({ ...input, text: 'Repeated blocker' }))
    );
    expect(
      repeats.every(
        (r) =>
          r.kind === 'completed' &&
          JSON.stringify(r.value) ===
            JSON.stringify(first.kind === 'completed' ? first.value : null)
      )
    ).toBe(true);
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
    ).toHaveLength(1);
  } finally {
    service.dispose();
    db.close();
  }
});

test('only Neo turns a worker question into a card, in its own words, keeping the answer route', async () => {
  const { db, service, send } = await setup();
  try {
    await send(input);
    expect(service.todos.listQuestions('ask')).toEqual([]);
    expect(service.todos.getTodo('todo')).toMatchObject({
      state: 'doing',
      report: 'Original blocker report',
    });
    const wake = db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' });
    expect(JSON.stringify(wake)).toContain('neo.question.ask with kind relay');
    const words = { todoId: 'todo', title: 'Deploy where?', options: ['Staging', 'Production'] };
    expect(await service.relayWorkerQuestion(words, 'someone-else')).toMatchObject({ ok: false });
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({
      ok: true,
      question: { text: 'Deploy where?', document: 'Original blocker report' },
    });
    const [card] = service.todos.listQuestions('ask');
    expect(service.todos.questionAnswers.list(card.id)).toHaveLength(1);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a worker question stays relayable after the worker turn ends', async () => {
  const { db, service, send } = await setup();
  try {
    await send(input);
    const now = Date.now() + 5_000;
    const ended = decideNeoTodoNudge(
      service.todoSessions.nudgeFacts('todo')!,
      { status: 'done', lastActivityAt: now },
      now,
      true
    );
    service.todoSessions.recordNudge('todo', ended!.next);
    const words = { todoId: 'todo', title: 'Deploy where?', options: ['Staging', 'Production'] };
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({ ok: true });
  } finally {
    service.dispose();
    db.close();
  }
});

const fresh = { adapter: 'hyperneo', id: 'fresh-worker' };

test.each([
  [
    'a dispatch to a fresh worker',
    (service: Awaited<ReturnType<typeof setup>>['service']) => {
      service.todoSessions.recordDispatch({
        todoId: 'todo',
        askId: 'ask',
        ref: fresh,
        observed: {},
        sent: null,
        keepIdentity: false,
      });
    },
  ],
  [
    'a binding to another worker',
    (service: Awaited<ReturnType<typeof setup>>['service']) => {
      service.todoSessions.bind('todo', fresh, Date.now());
    },
  ],
  [
    'a reopened todo awaiting its fresh worker',
    (service: Awaited<ReturnType<typeof setup>>['service']) => {
      service.todos.updateTodo(service.todos.getTodo('todo')!, { state: 'todo' }, Date.now());
    },
  ],
])('the old worker question is not relayed after %s', async (_, replace) => {
  const { db, service, send } = await setup();
  try {
    await send(input);
    replace(service);
    const words = { todoId: 'todo', title: 'Deploy where?', options: ['Staging', 'Production'] };
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('no_worker_question'),
    });
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a worker question in the configured locale reaches Neo', async () => {
  const { db, service, send } = await setup();
  try {
    db.updateGlobalSettings({ language: 'zh-Hans' });
    await send({
      ...input,
      question: { ...input.question, language: 'zh-Hans' },
    });
    const wake = db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' });
    expect(JSON.stringify(wake)).toContain(input.question.title);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a refused UI relay leaves the worker question staged', async () => {
  const { db, service, send } = await setup();
  try {
    await send({ ...input, text: 'Review the UI changes' });
    const words = { todoId: 'todo', title: 'Ready to proceed?', options: ['Yes', 'No'] };
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('ui_screenshots_required'),
    });
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
    expect(service.todoSessions.readNudge('todo')?.workerQuestion).toBeDefined();
  } finally {
    service.dispose();
    db.close();
  }
});

test('a relay uses the staged question once, whatever the language is by then', async () => {
  const { db, service, send } = await setup();
  try {
    await send(input);
    db.updateGlobalSettings({ language: input.question.language === 'en' ? 'zh-Hans' : 'en' });
    const words = { todoId: 'todo', title: '部署到哪里?', options: ['预发', '生产'] };
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({ ok: true });
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('no_worker_question'),
    });
    expect(service.todos.listQuestions('ask')).toHaveLength(1);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a question staged during a relay stays staged', async () => {
  const { db, service, send } = await setup();
  try {
    await send(input);
    const store = service.storeWorkerQuestion.bind(service);
    service.storeWorkerQuestion = (async (...args: Parameters<typeof store>) => {
      await send({ ...input, question: { ...input.question, title: 'Which region?' } });
      return store(...args);
    }) as typeof service.storeWorkerQuestion;
    const words = { todoId: 'todo', title: 'Deploy where?', options: ['Staging', 'Production'] };
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({ ok: true });
    expect(service.todoSessions.readNudge('todo')?.workerQuestion?.title).toBe('Which region?');
  } finally {
    service.dispose();
    db.close();
  }
});

test('a relay waits while the human already has a card for that todo', async () => {
  const { db, service, send } = await setup();
  try {
    await send(input);
    const words = { todoId: 'todo', title: 'Deploy where?', options: ['Staging', 'Production'] };
    await service.relayWorkerQuestion(words, 'neo');
    await send({ ...input, question: { ...input.question, title: 'Which region?' } });
    expect(
      await service.relayWorkerQuestion({ ...words, title: 'Which region?' }, 'neo')
    ).toMatchObject({ ok: false, reason: expect.stringContaining('card_open') });
    expect(service.todos.listQuestions('ask')).toHaveLength(1);
    expect(service.todoSessions.readNudge('todo')?.workerQuestion?.title).toBe('Which region?');
  } finally {
    service.dispose();
    db.close();
  }
});

test('a card Neo opens during the relay source lookup keeps the worker question staged', async () => {
  const { db, service, send } = await setup();
  try {
    await send(input);
    const read = service.readQuestionSource.bind(service);
    service.readQuestionSource = async (ref) => {
      service.todos.askQuestion(
        'neo-card',
        'ask',
        {
          text: 'Which branch?',
          kind: 'reply',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todoId: 'todo',
        },
        3
      );
      return read(ref);
    };
    const words = { todoId: 'todo', title: 'Deploy where?', options: ['Staging', 'Production'] };
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('card_open'),
    });
    expect(service.todos.listQuestions('ask').map((q) => q.text)).toEqual(['Which branch?']);
    expect(service.todoSessions.readNudge('todo')?.workerQuestion?.title).toBe(
      'Choose a destination'
    );
  } finally {
    service.dispose();
    db.close();
  }
});

test('a Neo card with the same words is not taken over by a worker relay', async () => {
  const { db, service, send } = await setup();
  try {
    await send(input);
    service.todos.askQuestion(
      'neo-card',
      'ask',
      {
        text: 'Deploy where?',
        kind: 'choice',
        options: ['Staging', 'Production'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todoId: 'todo',
        document: 'Neo context',
      },
      3
    );
    const words = { todoId: 'todo', title: 'Deploy where?', options: ['Staging', 'Production'] };
    expect(await service.relayWorkerQuestion(words, 'neo')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('card_open'),
    });
    expect(service.todos.getQuestion('neo-card')?.document).toBe('Neo context');
    expect(service.todos.questionAnswers.list('neo-card')).toEqual([]);
    expect(service.todoSessions.readNudge('todo')?.workerQuestion?.title).toBe(
      'Choose a destination'
    );
  } finally {
    service.dispose();
    db.close();
  }
});

test('a new worker question on the same todo wakes Neo again, and a repeat does not', async () => {
  const { db, service, send } = await setup();
  try {
    const wakes = () =>
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' });
    await send(input);
    await send(input);
    expect(wakes()).toHaveLength(1);
    await send({ ...input, question: { ...input.question, title: 'Which region?' } });
    expect(wakes()).toHaveLength(2);
    expect(JSON.stringify(wakes()[1].payload)).toContain('Which region?');
    await service.todoSessions.inputs.accept(
      'todo',
      'neo',
      { verb: 'send', ref: { adapter: 'hyperneo', id: 'worker' } },
      'Next step',
      Date.now()
    );
    await send(input);
    expect(wakes()).toHaveLength(3);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a worker cannot place a hold or create a card for another assigned worker', async () => {
  const { db, service, send } = await setup();
  try {
    expect(await send(input, 'stranger')).toMatchObject({
      kind: 'completed',
      value: { kind: 'rejected' },
    });
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
    expect(service.todos.getTodo('todo')?.state).toBe('doing');
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
    ).toHaveLength(0);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a covering card consumes the report and a failed hold rolls back question staging', async () => {
  const { db, service, send } = await setup();
  try {
    db.getDatabase().exec(
      "CREATE TRIGGER fail_wake BEFORE INSERT ON message_send_receipts BEGIN SELECT RAISE(ABORT, 'wake failed'); END"
    );
    const failed = await send(input);
    expect(failed.kind).not.toBe('completed');
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
    expect(service.todoSessions.readNudge('todo')?.workerQuestion).toBeUndefined();
    expect(service.todos.getTodo('todo')?.state).toBe('doing');
    db.getDatabase().exec('DROP TRIGGER fail_wake');
    const old = service.todos.askQuestion(
      'old-card',
      'ask',
      {
        todoId: 'todo',
        text: 'Old question',
        kind: 'choice',
        options: ['One', 'Two'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
      },
      1
    );
    const accepted = await send(input);
    expect(accepted).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(service.todos.listQuestions('ask').map((q) => q.id)).toEqual([old.id]);
    expect(service.todos.getTodo('todo')?.blockedBy).toBe('waiting');
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
    ).toHaveLength(0);
    expect(await send(input)).toEqual(accepted);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a hold arriving during the runner status lookup prevents a stale reminder', async () => {
  const { db, service } = await setup();
  const sends: string[] = [];
  try {
    const ref = { adapter: 'hyperneo', id: 'worker' };
    db.getDatabase()
      .prepare('UPDATE neo_todo_sessions SET target = ? WHERE todo_id = ?')
      .run(
        JSON.stringify({
          verb: 'start',
          adapter: 'hyperneo',
          place: { machine: 'test', name: 'Test' },
        }),
        'todo'
      );
    const runner = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db.getDatabase()).run.bind(gatewayFor(db.getDatabase())),
      store: service.todos,
      sessions: service.todoSessions,
      packs: () => [],
      changed: () => {},
      invoke: async (_caller, name, args) => {
        if (name === 'work.send') sends.push(name);
        if (name === 'work.status' && !('since' in args))
          service.todos.updateTodo(
            service.todos.getTodo('todo')!,
            {
              state: 'blocked',
              blockedBy: 'waiting',
              wait: { since: 2 },
              blockedReason: 'Choose',
              nextAction: 'Answer',
            },
            Date.now()
          );
        return {
          kind: 'completed',
          value: {
            ok: true,
            value: {
              ref,
              title: 'Worker',
              place: { machine: 'test', name: 'Test' },
              status: 'since' in args ? 'running' : 'stopped',
              lastActivityAt: Date.now() - 25 * 60_000,
            },
          },
        };
      },
      tell: async () => {},
      attend: async () => {
        sends.push('tell');
      },
    });
    await runner.refresh((message, error) => {
      throw new Error(`${message}: ${error}`);
    });
    expect(service.todos.getTodo('todo')?.blockedBy).toBe('waiting');
    expect(sends).toEqual([]);
  } finally {
    service.dispose();
    db.close();
  }
});

test('legacy ambiguous blockers wake triage once and malformed card reports have no effects', async () => {
  const { db, service, send } = await setup();
  try {
    expect(
      await send({ ...input, question: { ...input.question, options: ['Only'] } })
    ).toMatchObject({ kind: 'completed', value: { kind: 'rejected' } });
    expect(service.todos.listQuestions('ask')).toHaveLength(0);
    const { question: _question, ...legacy } = input;
    expect(await send(legacy)).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(await send(legacy)).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
    ).toHaveLength(1);
  } finally {
    service.dispose();
    db.close();
  }
});

test('repeating a large ambiguous report shares one wake despite fresh published references', async () => {
  const before = process.env.HYPERNEO_DATA_DIR;
  const root = mkdtempSync(join(tmpdir(), 'worker-report-files-'));
  process.env.HYPERNEO_DATA_DIR = root;
  const { db, service, send } = await setup();
  try {
    const legacy = { to: 'neo', kind: 'blocked', text: 'Original blocker\n'.repeat(400) };
    const first = await send(legacy);
    expect(first).toMatchObject({
      kind: 'completed',
      value: {
        kind: 'accepted',
        files: [expect.objectContaining({ byteLength: Buffer.byteLength(legacy.text) })],
      },
    });
    const wake = db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })[0];
    expect(JSON.stringify(wake.payload)).not.toContain(JSON.stringify(legacy.text).slice(1, -1));
    expect(JSON.stringify(wake.payload)).toContain('handoff.read');
    expect(await send(legacy)).toEqual(first);
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
    ).toHaveLength(1);
  } finally {
    service.dispose();
    db.close();
    if (before === undefined) delete process.env.HYPERNEO_DATA_DIR;
    else process.env.HYPERNEO_DATA_DIR = before;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a question from a session with no open todo appears on Neo’s recurring turn list', async () => {
  const { db, service, send } = await setup();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const sweep = createNeoStepSweep(db.getDatabase(), service.todos, 'neo', {
    sessions: service.todoSessions,
    packs: () => [],
    limits: () => ({ running: 6, perGroup: 3 }),
    scan: async () => [],
    tell: createNeoAttention({
      kinds: () => NEO_ATTENTION_KINDS,
      read: () => ({ covered: false, latestReportAt: null }),
      ...neoAttentionDelivery(db.getDatabase(), () => 'neo'),
      dropped: () => {},
    }),
    failed: (_event, error) => {
      throw error;
    },
  });
  const wakes = () =>
    db
      .getJobQueueRepo()
      .listActiveByPayload('mailbox', { 'to.sessionId': 'neo', origin: 'neo.attention' })
      .map((job) => JSON.stringify(job.payload))
      .filter((text) => text.includes('Close the merged todo'));
  try {
    const sent = await send(
      { to: 'neo', kind: 'question', text: 'Close the merged todo\nIts pull request merged.' },
      'stranger'
    );
    expect(sent).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    const asks = service.todos.listOpenMatters().filter((ask) => ask.id !== 'ask');
    expect(asks).toHaveLength(1);
    const [request] = service.todos.listTodos(asks[0].id);
    expect(request).toMatchObject({ title: 'Close the merged todo', state: 'todo' });
    expect(request.approvedAt).not.toBeNull();
    const before = wakes().length;
    await sweep(now + 30 * 60_000);
    expect(wakes()).toHaveLength(before + 1);
    expect(wakes().at(-1)).toContain('# Neo attention round');
    expect(wakes().at(-1)).toContain(`(${request.id}): it is ready and the daemon cannot start it`);
    await sweep(now + 70 * 60_000);
    expect(wakes()).toHaveLength(before + 1);
    expect(sweep.helped).toEqual([
      expect.stringContaining(`(${request.id}): it is ready and the daemon cannot start it`),
    ]);
    expect(
      await send({ to: 'neo', kind: 'question', text: 'Which region should I use?' }, 'worker')
    ).toMatchObject({ kind: 'completed', value: { kind: 'accepted' } });
    expect(service.todos.listOpenMatters().filter((ask) => ask.id !== 'ask')).toHaveLength(1);
  } finally {
    clock.mockRestore();
    service.dispose();
    db.close();
  }
});

test('a request names its ask on the session message, and a worker report on an open todo does not', async () => {
  const { db, service, send } = await setup();
  const delivered = () =>
    db
      .getJobQueueRepo()
      .listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
      .map((job) => JSON.stringify(job.payload));
  try {
    await send({ to: 'neo', kind: 'question', text: 'Label the pull request' }, 'stranger');
    const [ask] = service.todos.listOpenMatters().filter((item) => item.id !== 'ask');
    const request = delivered().find((text) => text.includes('Label the pull request'));
    expect(request).toContain(`from-session=\\"stranger\\" ask=\\"${ask.id}\\"`);
    await send({ to: 'neo', kind: 'question', text: 'Which region should I use?' }, 'worker');
    const report = delivered().find((text) => text.includes('Which region should I use?'));
    expect(report).toContain('from-session=\\"worker\\"');
    expect(report).not.toContain(' ask=');
  } finally {
    service.dispose();
    db.close();
  }
});

test('a request todo names its sender, and a repeat after Neo closes it records nothing', async () => {
  const { db, service, send } = await setup();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const count = (sql: string) => (db.getDatabase().prepare(sql).get() as { n: number }).n;
  const records = () => ({
    receipts: count('SELECT COUNT(*) AS n FROM message_send_receipts'),
    mailbox: count("SELECT COUNT(*) AS n FROM job_queue WHERE queue = 'mailbox'"),
    asks: count('SELECT COUNT(*) AS n FROM neo_matters'),
    todos: count('SELECT COUNT(*) AS n FROM neo_todos'),
  });
  try {
    db.getDatabase()
      .prepare(
        "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('neo','Neo','/synthetic','2026-10-25','2026-10-25','active','{}','{}')"
      )
      .run();
    const request = { to: 'neo', kind: 'question', text: 'Close the merged todo' };
    const first = await send(request, 'stranger');
    if (first.kind !== 'completed') throw new Error(JSON.stringify(first));
    const { messageId } = first.value as {
      messageId: `${string}-${string}-${string}-${string}-${string}`;
    };
    const [ask] = service.todos.listOpenMatters().filter((item) => item.id !== 'ask');
    const [todo] = service.todos.listTodos(ask.id);
    expect(todo.named).toEqual({ requestFrom: 'stranger' });
    const job = db.getJobQueueRepo().dequeue('mailbox')[0];
    await db.saveUserMessage(
      'neo',
      {
        type: 'user',
        uuid: messageId,
        session_id: 'neo',
        parent_tool_use_id: null,
        message: { role: 'user', content: 'synthetic' },
      },
      'consumed'
    );
    db.getJobQueueRepo().complete(job.id, {});
    service.todos.updateTodo(todo, { state: 'done', finishedAt: now }, now);
    clock.mockReturnValue(now + 11 * 60_000);
    const before = records();
    expect(await send(request, 'stranger')).toMatchObject({
      kind: 'completed',
      value: { kind: 'rejected' },
    });
    expect(records()).toEqual(before);
  } finally {
    clock.mockRestore();
    service.dispose();
    db.close();
  }
});

test('a retried request whose todo failed to record records it on the retry, waking Neo once', async () => {
  const { db, service, send } = await setup();
  const request = {
    to: 'neo',
    kind: 'question',
    text: 'Close the merged todo',
    idempotencyKey: 'request-once',
  };
  const wakes = () =>
    db
      .getJobQueueRepo()
      .listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
      .filter((job) => JSON.stringify(job.payload).includes('Close the merged todo'));
  const sql = db.getDatabase();
  sql.exec(`CREATE TRIGGER fail_todo BEFORE INSERT ON neo_todos
    BEGIN SELECT RAISE(ABORT, 'synthetic todo write failure'); END`);
  try {
    expect(await send(request, 'stranger')).not.toMatchObject({
      kind: 'completed',
      value: { kind: 'accepted' },
    });
    expect(sql.prepare('SELECT key FROM message_send_receipts').all()).toEqual([]);
    sql.exec('DROP TRIGGER fail_todo');
    expect(await send(request, 'stranger')).toMatchObject({
      kind: 'completed',
      value: { kind: 'accepted' },
    });
    const asks = service.todos.listOpenMatters().filter((ask) => ask.id !== 'ask');
    expect(asks).toHaveLength(1);
    expect(service.todos.listTodos(asks[0].id)).toHaveLength(1);
    expect(wakes()).toHaveLength(1);
  } finally {
    service.dispose();
    db.close();
  }
});

async function replySetup(forward: RemoteSendForwarder) {
  const db = await createTestDb();
  const sent: SessionSent[] = [];
  const forwarded: { target: string; idempotencyKey?: string; origin: string }[] = [];
  const workNotices: { input: z.infer<typeof SendWorkInputSchema>; from?: string }[] = [];
  let registry = createOperationRegistry([]);
  const service = createNeoService(
    db,
    { getOperationRegistry: () => registry } as unknown as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  registry = createOperationRegistry([
    defineOperation({
      name: 'work.send',
      description: 'Synthetic work notice recipient',
      inputSchema: SendWorkInputSchema,
      resultSchema: SendWorkResultSchema,
      policy: { safetyClass: 'mutate' },
      execute: async (input, caller) => {
        workNotices.push({ input, from: caller.sessionId });
        return { ok: true as const, value: { delivered: false, inputId: 'queued-reply' } };
      },
    }),
    createSendMessageOperation(
      db.getJobQueueRepo(),
      (id) => {
        if (id === 'broken') throw new Error('synthetic session read failure');
        return id === 'gone' ? null : (db.getSession(id)?.status ?? null);
      },
      async (target, input, origin) => {
        forwarded.push({
          target: `${target.daemonId}/${target.sessionId}`,
          idempotencyKey: input.idempotencyKey,
          origin,
        });
        return forward(target, input, origin);
      },
      undefined,
      undefined,
      (item) => {
        sent.push(item);
      },
      (id) => id === 'neo',
      (...args) => service.handleWorkerQuestion(...args)
    ),
  ]);
  service.repo.reserveBinding({ sessionId: 'neo', projectId: null, kind: 'neo' });
  const closeOnly = async (sender: string) => {
    recordNeoRequestTodo(service.todos, {
      incident: sender,
      neoSession: 'neo',
      sender,
      text: 'Close the merged todo',
      messageId: 'request-message',
      now: 1,
    });
    const [ask] = service.todos.listOpenMatters();
    const [todo] = service.todos.listTodos(ask.id);
    const closed = await gatewayFor(db.getDatabase()).run(neoTodoMutations, {
      input: { kind: 'done', todoId: todo.id, reason: 'Merged' },
      now: Date.now(),
    });
    expect(closed).toMatchObject({ ok: true });
  };
  const close = async (sender: string) => {
    await closeOnly(sender);
    const jobs = db.getJobQueueRepo().dequeue(NEO_REQUEST_REPLY, 10);
    expect(jobs).toHaveLength(1);
    return service.deliverRequestReply(jobs[0]);
  };
  const wakes = (text: string) =>
    db
      .getJobQueueRepo()
      .listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })
      .filter((job) => JSON.stringify(job.payload).includes(text));
  return { db, service, sent, forwarded, workNotices, close, closeOnly, wakes };
}

test('a request from an attached remote session is answered once through the remote forwarder', async () => {
  const { db, service, sent, forwarded, close, wakes } = await replySetup(async () => ({
    kind: 'accepted',
    mailboxId: 'remote-mailbox',
    messageId: 'remote-message',
  }));
  try {
    expect(await close('daemon:peer::session:worker')).toEqual({ kind: 'accepted' });
    expect(forwarded).toEqual([
      expect.objectContaining({ target: 'peer/worker', origin: 'session:neo' }),
    ]);
    expect(forwarded[0].idempotencyKey).toMatch(/^neo-request-reply:/);
    expect(sent).toEqual([
      expect.objectContaining({
        fromSession: 'neo',
        toSession: 'daemon:peer::session:worker',
        text: 'Neo closed your request "Close the merged todo" as done: Merged\nNo todo was added for it.',
      }),
    ]);
    expect(wakes('did not reach')).toEqual([]);
  } finally {
    service.dispose();
    db.close();
  }
});

test.each([
  ['claude-desktop:local_fixture', { adapter: 'claude-desktop', id: 'local_fixture' }],
  [
    'claude-code:00000000-0000-4000-8000-000000000001',
    { adapter: 'claude-code', id: '00000000-0000-4000-8000-000000000001' },
  ],
  [
    'daemon:peer::session:claude-code%3A00000000-0000-4000-8000-000000000001',
    { adapter: 'claude-code', id: '00000000-0000-4000-8000-000000000001', daemon: 'peer' },
  ],
] as const)('a request from %s is answered once as a work notice', async (sender, ref) => {
  const { db, service, close, forwarded, workNotices, wakes } = await replySetup(async () => ({
    kind: 'rejected',
    reason: 'Unexpected session forward',
  }));
  try {
    const result = await close(sender);
    expect(workNotices).toEqual([
      {
        from: 'neo',
        input: {
          ref,
          notice: true,
          idempotencyKey: expect.stringMatching(/^neo-request-reply:/),
          message:
            'Neo closed your request "Close the merged todo" as done: Merged\nNo todo was added for it.',
        },
      },
    ]);
    expect(result).toEqual({ kind: 'accepted' });
    expect(forwarded).toEqual([]);
    expect(wakes('did not reach')).toEqual([]);
  } finally {
    service.dispose();
    db.close();
  }
});

test('an unreachable remote requester or a gone local one wakes Neo with the failed answer', async () => {
  for (const sender of ['daemon:peer::session:worker', 'gone']) {
    const { db, service, sent, close, wakes } = await replySetup(async () => ({
      kind: 'rejected',
      reason: 'unavailable: daemon peer is unreachable',
    }));
    try {
      expect(await close(sender)).toEqual({ kind: 'rejected' });
      expect(sent).toEqual([]);
      expect(wakes(`did not reach session ${sender}`)).toHaveLength(1);
    } finally {
      service.dispose();
      db.close();
    }
  }
});

test.each(['stranger', 'claude-desktop:registered'])(
  'a registered daemon session %s receives one answer in its mailbox',
  async (sender) => {
    const { db, service, sent, close, workNotices } = await replySetup(async () => {
      throw new Error('no remote');
    });
    try {
      await db.createSession(createTestSession(sender));
      expect(await close(sender)).toEqual({ kind: 'accepted' });
      expect(sent).toHaveLength(1);
      expect(
        db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': sender })
      ).toHaveLength(1);
      expect(workNotices).toEqual([]);
    } finally {
      service.dispose();
      db.close();
    }
  }
);

test('a reply that keeps failing to send wakes Neo on its last attempt instead of dying silently', async () => {
  const { db, service, sent, closeOnly, wakes } = await replySetup(async () => {
    throw new Error('no remote');
  });
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    await closeOnly('broken');
    const queue = db.getJobQueueRepo();
    const outcomes: string[] = [];
    let id = '';
    for (let attempt = 0; attempt < 10; attempt++) {
      clock.mockReturnValue(start + (attempt + 1) * 3_600_000);
      const [job] = queue.dequeue(NEO_REQUEST_REPLY, 1);
      if (!job) break;
      id = job.id;
      try {
        const result = await service.deliverRequestReply(job);
        queue.complete(job.id, result);
        outcomes.push(String(result.kind));
      } catch (error) {
        queue.fail(job.id, String(error));
        outcomes.push('retry');
      }
    }
    expect(outcomes).toEqual(['retry', 'retry', 'retry', 'retry', 'failed']);
    expect(sent).toEqual([]);
    expect(wakes('did not reach session broken')).toHaveLength(1);
    expect(queue.getJob(id)?.status).toBe('completed');
  } finally {
    clock.mockRestore();
    service.dispose();
    db.close();
  }
});

test('the settle reply keeps its own key apart from the close reply, also through a deferred retry', async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  let limited = true;
  const { db, service, forwarded } = await replySetup(async (_target, input) => {
    if (limited && input.idempotencyKey?.startsWith('neo-request-settled:')) {
      limited = false;
      return { kind: 'rejected', reason: 'rate_limited: synthetic' };
    }
    return { kind: 'accepted', mailboxId: 'remote-mailbox', messageId: 'remote-message' };
  });
  try {
    recordNeoRequestTodo(service.todos, {
      incident: 'split',
      neoSession: 'neo',
      sender: 'daemon:peer::session:worker',
      text: 'Label and review',
      messageId: 'request-message',
      now: 1,
    });
    const [ask] = service.todos.listOpenMatters();
    const [request] = service.todos.listTodos(ask.id);
    service.todos.addTodo(
      'label',
      ask.id,
      { title: 'Label', doneWhen: 'Labelled', check: null, instruction: null, named: null },
      1
    );
    await gatewayFor(db.getDatabase()).run(neoTodoMutations, {
      input: { kind: 'done', todoId: request.id, reason: 'Split' },
      now: start,
    });
    service.todos.updateTodo(
      service.todos.getTodo('label')!,
      { state: 'done', reason: 'Labelled', finishedAt: start },
      start
    );
    service.todos.settleMatter(service.todos.getMatter(ask.id)!, 'done', 'All done', start);
    const queue = db.getJobQueueRepo();
    const deliver = async () => {
      const kinds: string[] = [];
      for (const job of queue.dequeue(NEO_REQUEST_REPLY, 10)) {
        const result = await service.deliverRequestReply(job);
        queue.complete(job.id, result);
        kinds.push(String(result.kind));
      }
      return kinds;
    };
    expect(await deliver()).toEqual(['accepted', 'deferred']);
    clock.mockReturnValue(start + 11 * 60_000);
    expect(await deliver()).toEqual(['accepted']);
    expect(forwarded.map((item) => item.idempotencyKey)).toEqual([
      `neo-request-reply:${request.id}`,
      `neo-request-settled:${ask.id}`,
      `neo-request-settled:${ask.id}`,
    ]);
  } finally {
    clock.mockRestore();
    service.dispose();
    db.close();
  }
});

test('seven answers to one sender within a minute all arrive; the rate-limited one waits and retries', async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const { db, service, sent, wakes } = await replySetup(async () => {
    throw new Error('no remote');
  });
  try {
    await db.createSession(createTestSession('stranger'));
    const queue = db.getJobQueueRepo();
    const outcomes: string[] = [];
    for (let i = 0; i < 7; i++) {
      recordNeoRequestTodo(service.todos, {
        incident: `request-${i}`,
        neoSession: 'neo',
        sender: 'stranger',
        text: `Request ${i}`,
        messageId: `request-message-${i}`,
        now: 1,
      });
      const ask = service.todos.listOpenMatters().find((item) => item.title === `Request ${i}`)!;
      const [todo] = service.todos.listTodos(ask.id);
      await gatewayFor(db.getDatabase()).run(neoTodoMutations, {
        input: { kind: 'done', todoId: todo.id, reason: 'Merged' },
        now: Date.now(),
      });
      const [job] = queue.dequeue(NEO_REQUEST_REPLY, 1);
      const result = await service.deliverRequestReply(job);
      queue.complete(job.id, result);
      outcomes.push(String(result.kind));
    }
    expect(outcomes).toEqual([...Array(6).fill('accepted'), 'deferred']);
    expect(queue.dequeue(NEO_REQUEST_REPLY, 1)).toEqual([]);
    clock.mockReturnValue(start + 11 * 60_000);
    const [later] = queue.dequeue(NEO_REQUEST_REPLY, 1);
    expect(await service.deliverRequestReply(later)).toEqual({ kind: 'accepted' });
    expect(sent.map((item) => item.text)).toEqual(
      Array.from(
        { length: 7 },
        (_, i) =>
          `Neo closed your request "Request ${i}" as done: Merged\nNo todo was added for it.`
      )
    );
    expect(wakes('did not reach')).toEqual([]);
  } finally {
    clock.mockRestore();
    service.dispose();
    db.close();
  }
});

test('a lost answer wakes Neo even under an open ask card, and a replayed job wakes it once', async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const { db, service, wakes } = await replySetup(async () => {
    throw new Error('no remote');
  });
  try {
    recordNeoRequestTodo(service.todos, {
      incident: 'gone',
      neoSession: 'neo',
      sender: 'gone',
      text: 'Close the merged todo',
      messageId: 'request-message',
      now: 1,
    });
    const [ask] = service.todos.listOpenMatters();
    const [todo] = service.todos.listTodos(ask.id);
    service.todos.askQuestion(
      'shared',
      ask.id,
      {
        kind: 'reply',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
        text: 'Which release?',
      },
      2
    );
    await gatewayFor(db.getDatabase()).run(neoTodoMutations, {
      input: { kind: 'done', todoId: todo.id, reason: 'Merged' },
      now: Date.now(),
    });
    expect(service.todos.getQuestion('shared')?.state).toBe('open');
    const [job] = db.getJobQueueRepo().dequeue(NEO_REQUEST_REPLY, 1);
    expect(await service.deliverRequestReply(job)).toEqual({ kind: 'rejected' });
    clock.mockReturnValue(start + 3_600_000);
    expect(await service.deliverRequestReply(job)).toEqual({ kind: 'rejected' });
    expect(wakes('did not reach session gone')).toHaveLength(1);
  } finally {
    clock.mockRestore();
    service.dispose();
    db.close();
  }
});

test('a checker pass records the plan check when the plan has no recorded doer', async () => {
  const { db, service, send } = await setup();
  try {
    const plan = service.todos.addTodo(
      'plan',
      'ask',
      {
        title: 'Plan',
        doneWhen: 'Planned',
        instruction: null,
        check: null,
        named: null,
      },
      3
    );
    db.getDatabase().prepare("UPDATE neo_todos SET plan = 1 WHERE id = 'plan'").run();
    service.todos.addTodo(
      'step',
      'ask',
      {
        title: 'Step',
        doneWhen: 'Built',
        instruction: null,
        check: null,
        named: null,
        dependsOn: [plan.id],
      },
      3
    );
    const deliveries = new WorkDeliveryInputRepository(db.getDatabase());
    const checker = await deliveries.accept(
      plan.id,
      'session:neo',
      {
        verb: 'start',
        adapter: 'hyperneo',
        place: { machine: 'test', name: 'Test' },
        planStepIds: ['step'],
      },
      'Check the plan',
      4
    );
    await deliveries.recordOutcome(
      checker,
      { ref: { adapter: 'hyperneo', id: 'checker' }, model: 'checker-model' },
      5
    );

    await send(
      {
        to: 'neo',
        text: 'Plan passes',
        check: { verdict: 'pass', stepIds: ['step'] },
      },
      'checker'
    );

    expect(service.todos.getTodo(plan.id)?.planCheck).toMatchObject({
      session: 'checker',
      model: 'checker-model',
      stepIds: ['step'],
    });
  } finally {
    service.dispose();
    db.close();
  }
});

test("a done report's remaining lands on the named todo only from that todo's doer", async () => {
  const { db, service, send } = await setup();
  try {
    const sql = db.getDatabase();
    sql
      .prepare(
        "INSERT INTO neo_todo_roles (todo_id, role, adapter, id, at) VALUES ('todo', 'do', 'hyperneo', 'worker', 2)"
      )
      .run();
    service.todos.addTodo(
      'other',
      'ask',
      { title: 'Other', doneWhen: 'Done', instruction: null, check: null, named: null },
      3
    );
    const remaining = (id: string) =>
      JSON.parse(
        (
          sql.prepare('SELECT remaining_json AS json FROM neo_todos WHERE id = ?').get(id) as {
            json: string | null;
          }
        ).json ?? 'null'
      );

    const stranger = await send(
      { to: 'neo', kind: 'done', text: 'Done', remaining: { todoId: 'todo', items: [] } },
      'stranger'
    );
    expect(stranger.kind).toBe('completed');
    expect(remaining('todo')).toBeNull();

    const elsewhere = await send({
      to: 'peer',
      kind: 'done',
      text: 'Done',
      remaining: { todoId: 'todo', items: [] },
    });
    expect(elsewhere.kind).toBe('completed');
    expect(remaining('todo')).toBeNull();

    const refusedCheck = await send({
      to: 'neo',
      kind: 'done',
      text: 'First PR merged and the plan passes',
      check: { verdict: 'pass', stepIds: ['step'] },
      remaining: { todoId: 'todo', items: ['next PR'] },
    });
    expect(refusedCheck).toEqual({
      kind: 'completed',
      value: { kind: 'rejected', reason: 'no_check_delivery' },
    });
    expect(remaining('todo')).toBeNull();

    await send({
      to: 'neo',
      kind: 'done',
      text: 'First PR merged',
      remaining: { todoId: 'todo', items: ['next PR'] },
    });
    expect(remaining('todo')).toMatchObject({ report: { session: 'worker', items: ['next PR'] } });
    expect(remaining('todo').report.at).toBeNumber();
    expect(remaining('other')).toBeNull();

    await send({
      to: 'neo',
      kind: 'done',
      text: 'All done',
      remaining: { todoId: 'todo', items: [] },
    });
    expect(remaining('todo')).toMatchObject({
      report: { session: 'worker', items: [], text: 'All done' },
    });
  } finally {
    service.dispose();
    db.close();
  }
});

test('remaining is refused on a report that is not kind done', async () => {
  const { db, service, send } = await setup();
  try {
    const result = await send({
      to: 'neo',
      kind: 'blocked',
      text: 'Stuck',
      remaining: { todoId: 'todo', items: [] },
    });
    expect(result).toMatchObject({ kind: 'failed', code: 'invalid_input' });
    expect(JSON.stringify(result)).toContain('remaining requires kind done');
  } finally {
    service.dispose();
    db.close();
  }
});
