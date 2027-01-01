import { NEO_ANSWER_JOB } from '../../../../src/storage/repositories/neo-question-answer-repository.ts';
import type { NeoAnswerJob } from '../../../../src/lib/neo/question-operations.ts';
import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository.ts';
import { vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@hyperneo/shared';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository.ts';
import { JobQueueProcessor } from '../../../../src/storage/job-queue-processor.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { expect, test } from 'bun:test';
import {
  createNeoWorkerQuestionWriter,
  createNeoQuestionOperations,
} from '../../../../src/lib/neo/question-operations.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createNeoQuestionAnswerDelivery } from '../../../../src/lib/neo/question-answer-delivery.ts';
import { nextStepOwner } from '../../../../src/lib/neo/attention/owner.ts';
import { neoDerivedId } from '../../../../src/lib/neo/derived-id.ts';
import type { OperationOutcome } from '../../../../src/lib/operations/invoke.ts';
import type { NeoTodoRunnerDeps } from '../../../../src/lib/neo/todo-runner.ts';
import { handoffPromptToMailbox } from '../../../../src/lib/mailbox/handoff.ts';
import { workInput, recentWorkInputs } from '../../../../src/lib/drivers/work-messages.ts';
import { readHyperneoInputs } from '../../../../src/storage/repositories/hyperneo-work-detail-read.ts';
import { readWorkInputTurn } from '../../../../src/storage/work-turns.ts';

async function fixture(path = ':memory:', title = 'Choose a destination') {
  const db = new Database(path);
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  store.openMatter({
    id: 'ask',
    sessionId: 'neo',
    projectId: null,
    originMessageId: null,
    title: 'Build',
    request: 'Build',
    createdAt: 1,
  });
  const todo = store.addTodo(
    'todo',
    'ask',
    { title: 'Build', doneWhen: 'Built', instruction: null, check: null, named: null },
    1
  );
  const source = {
    adapter: 'hyperneo' as const,
    id: 'worker',
    name: 'Worker',
    label: 'Worker',
    provider: 'Synthetic',
    link: null,
  };
  sessions.bind(todo.id, source, 2);
  store.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
  const write = createNeoWorkerQuestionWriter(
    store,
    sessions,
    () => 'en',
    async (ref) => ({ ...source, ...ref })
  );
  const report = {
    todoId: todo.id,
    kind: 'blocked',
    title,
    options: ['Staging', 'Production'],
    language: 'en',
    report: 'Need a destination',
  };
  const result = await write(source, report);
  if (!result.ok) throw new Error(result.reason);
  const get = createNeoQuestionOperations(store, async () => {}).find(
    (op) => op.name === 'neo.question.get'
  )!;
  const read = (questionId = result.question.id) => get.execute({ questionId }, { source: 'rpc' });
  return { db, store, source, write, report, question: result.question, read };
}

async function deliveryFixture(answer = true) {
  const f = await fixture();
  if (answer) f.store.answerQuestion(f.question, ['Staging'], 'button', 4);
  const inputs = new Map<string, string>();
  const notes = new Map<string, string>();
  let failed = false;
  const invoke: NeoTodoRunnerDeps['invoke'] = async (
    _caller,
    _name,
    input
  ): Promise<OperationOutcome> => {
    if (failed)
      return {
        kind: 'completed',
        value: { ok: false, reason: 'not_delivered', detail: 'Unavailable' },
      };
    inputs.set(String(input.idempotencyKey), String(input.message));
    return { kind: 'completed', value: { ok: true, value: { delivered: true } } };
  };
  const flush = createNeoQuestionAnswerDelivery(
    f.store,
    new NeoTodoSessionRepository(f.db),
    invoke,
    async (_session, key, content) => {
      notes.set(key, String(content));
    },
    (error) => {
      throw error;
    }
  );
  return {
    ...f,
    inputs,
    notes,
    flush,
    fail(value: boolean) {
      failed = value;
    },
  };
}

test('cancelling a held action tells the worker once without answering or sending desktop input', async () => {
  const f = await deliveryFixture(false);
  try {
    const action = {
      kind: 'send',
      app: 'example.app',
      summary: 'Send the draft',
      call: { tool: 'press_key', args: { key: 'Return' } },
    };
    f.db
      .prepare('UPDATE neo_questions SET action_json = ? WHERE id = ?')
      .run(JSON.stringify(action), f.question.id);
    f.store.holdQuestion(f.question.id, true, 'hold', 5);
    const card = f.store.getQuestion(f.question.id)!;
    expect(f.store.discardQuestion(card, 'Cancelled', 6)).toMatchObject({
      state: 'retired',
      answer: null,
      answeredBy: null,
      answeredAt: null,
    });
    await f.flush();
    await f.flush();
    expect([...f.inputs.values()]).toEqual([expect.stringContaining('Do not ask again')]);
    expect(f.notes.size).toBe(0);
    expect(f.store.getQuestion(card.id)?.action?.outcome).toBeUndefined();
  } finally {
    f.db.close();
  }
});

test('a late payment approval reaches the worker without a saved input outcome', async () => {
  const f = await deliveryFixture(false);
  try {
    const action = {
      kind: 'payment',
      app: 'example.app',
      summary: 'Pay Example Store USD 14 for a book',
      call: { tool: 'click', args: {} },
    };
    f.db
      .prepare('UPDATE neo_questions SET action_json = ? WHERE id = ?')
      .run(JSON.stringify(action), f.question.id);
    const card = f.store.getQuestion(f.question.id)!;
    f.store.answerQuestion(card, [card.options![0]], 'button', card.createdAt + 86400000);
    await f.flush(card.id);
    await f.flush();
    const [message] = f.inputs.values();
    expect(message).toContain(action.summary);
    expect(message).toContain('amount, currency and payee');
    expect(message).toContain('no charge has been made');
    expect(message).toContain('ask again');
    expect(message).not.toContain('declined');
    expect(f.store.questionAnswers.list(card.id)[0].state).toBe('accepted');
  } finally {
    f.db.close();
  }
});

test('a sweep delivers a finished desktop outcome once and waits during dispatch', async () => {
  const f = await deliveryFixture();
  try {
    const record = f.db.prepare('UPDATE neo_questions SET action_json = ? WHERE id = ?');
    const action = {
      kind: 'send',
      app: 'example.app',
      summary: 'Send the draft',
      call: { tool: 'press_key', args: { key: 'Return' } },
    };
    record.run(JSON.stringify({ ...action, outcome: 'pending' }), f.question.id);
    await f.flush();
    expect(f.inputs.size).toBe(0);
    record.run(JSON.stringify({ ...action, outcome: { unknown: 'Lost reply' } }), f.question.id);
    await f.flush();
    await f.flush();
    expect([...f.inputs.values()]).toEqual([expect.stringContaining('Action outcome: unknown')]);
    expect(f.store.questionAnswers.list(f.question.id)[0].state).toBe('accepted');
  } finally {
    f.db.close();
  }
});

test('a HyperNeo answer reaches the bound session and releases its hold once', async () => {
  const f = await deliveryFixture();
  try {
    await f.flush();
    expect(f.inputs.size).toBe(1);
    expect([...f.inputs.values()].join()).toContain('Staging');
    expect([...f.inputs.values()][0]).toMatch(
      /^The human answered[\s\S]*\n\[worker-answer:[a-f0-9-]+\]$/
    );
    const verification = `Question ${f.question.id}. Verify with: hyperneo question ${f.question.id}`;
    expect([...f.inputs.values()][0].split('\n')).toContain(verification);
    expect([...f.notes.values()].join()).toContain('Staging');
    expect([...f.notes.values()].join()).not.toContain(verification);
    expect(await f.read()).toMatchObject({
      answerDelivery: [{ state: 'accepted' }],
      answeredByHuman: true,
    });
    expect(f.store.getTodo('todo')).toMatchObject({ state: 'doing', blockedBy: null });
    await f.flush();
    expect(f.inputs.size).toBe(1);
    expect(f.notes.size).toBe(1);
  } finally {
    f.db.close();
  }
});

test('a refused HyperNeo admission keeps its answer pending until a successful retry', async () => {
  const f = await deliveryFixture();
  try {
    f.fail(true);
    await f.flush();
    expect(f.store.getTodo('todo')?.state).toBe('doing');
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
    f.fail(false);
    await f.flush();
    expect(f.inputs.size).toBe(1);
    expect(f.store.getTodo('todo')?.state).toBe('doing');
  } finally {
    f.db.close();
  }
});

test.each(['', '\nThe human pressed Staging on the card.'])(
  'accepts a button answer queued before question IDs without sending again (%j)',
  async (provenance) => {
    const f = await deliveryFixture();
    try {
      const [route] = f.store.questionAnswers.pending(f.question.id);
      const { adapter, id, daemon } = route.sourceSession;
      const key = neoDerivedId(JSON.stringify([route.id, adapter, id, daemon]));
      expect(f.store.questionAnswers.claim(route.id, key)).toBe(true);
      const inputs = new WorkDeliveryInputRepository(f.db);
      const ref = { adapter, id };
      const inputId = await inputs.accept(
        route.todoId,
        'neo',
        { verb: 'send', ref },
        `The human answered "${f.question.text}": 1 (Staging).${provenance}\n[worker-answer:${key}]`,
        Date.now()
      );
      await f.flush();
      expect(f.inputs.size).toBe(0);
      expect(await f.read()).toMatchObject({
        answerDelivery: [{ state: 'pending', receipt: key }],
      });
      await inputs.recordOutcome(inputId, { ref, delivery: { delivered: true } }, Date.now());
      await f.flush();
      expect(f.inputs.size).toBe(0);
      expect(await f.read()).toMatchObject({
        answerDelivery: [{ state: 'accepted', receipt: key }],
      });
    } finally {
      f.db.close();
    }
  }
);

test('a card that opens during answer notification defers worker delivery before the claim', async () => {
  const f = await fixture();
  try {
    f.store.answerQuestion(f.question, ['Staging'], 'button', 4);
    const sends: string[] = [];
    let opened = false;
    const flush = createNeoQuestionAnswerDelivery(
      f.store,
      new NeoTodoSessionRepository(f.db),
      async (_caller, name) => {
        sends.push(name);
        return { kind: 'completed', value: { ok: true, value: { delivered: true } } };
      },
      async () => {
        if (opened) return;
        opened = true;
        f.store.askQuestion(
          'second-card',
          'ask',
          {
            text: 'Ready to proceed?',
            kind: 'reply',
            options: null,
            multiple: false,
            noLabel: null,
            yesLabel: null,
            todos: ['todo'],
          },
          5
        );
      },
      (error) => {
        throw error;
      }
    );
    await flush();
    expect(sends).toEqual([]);
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending', receipt: null }] });
    f.store.answerQuestion(f.store.getQuestion('second-card')!, 'Ready', 'button', 6);
    await flush();
    expect(sends).toEqual(['work.send']);
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
  } finally {
    f.db.close();
  }
});

test('a lost acknowledgement resends the same key and the mailbox admits it once', async () => {
  const f = await fixture();
  f.store.answerQuestion(f.question, ['Staging'], 'button', 4);
  const jobQueue = new JobQueueRepository(f.db);
  let loseReply = true;
  const warnings: unknown[] = [];
  const createDelivery = () =>
    createNeoQuestionAnswerDelivery(
      f.store,
      new NeoTodoSessionRepository(f.db),
      async (_caller, _name, input) => {
        const admitted = await handoffPromptToMailbox({
          to: 'session:worker',
          origin: 'session:neo',
          message: {
            type: 'user',
            message: { role: 'user', content: String(input.message) },
            parent_tool_use_id: null,
          },
          messageUuid: String(input.idempotencyKey),
          once: true,
          jobQueue,
        });
        expect(admitted.kind).toBe('enqueued');
        if (loseReply) throw new Error('Synthetic lost acknowledgement');
        return { kind: 'completed', value: { ok: true, value: { delivered: true } } };
      },
      async () => {},
      (error) => {
        warnings.push(error);
      }
    );
  try {
    await createDelivery()();
    expect(warnings).toHaveLength(1);
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
    expect(f.store.getTodo('todo')?.state).toBe('doing');
    loseReply = false;
    await createDelivery()();
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
    expect(f.store.getTodo('todo')).toMatchObject({ state: 'doing', blockedBy: null });
    expect(jobQueue.listActiveByPayload('mailbox', { 'to.sessionId': 'worker' })).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

test('an old accepted answer cannot release a newer unanswered worker card', async () => {
  const f = await deliveryFixture();
  try {
    await f.flush();
    await f.write(f.source, { ...f.report, title: 'Choose the next destination' });
    f.store.updateTodo(f.store.getTodo('todo')!, { state: 'doing' }, 9);
    expect(f.store.getTodo('todo')?.blockedBy).toBe('waiting');
  } finally {
    f.db.close();
  }
});

async function externalFixture(path = ':memory:', title = 'Choose a destination') {
  const f = await fixture(path, title);
  const peer = { ...f.source, adapter: 'codex-desktop' };
  new NeoTodoSessionRepository(f.db).bind('todo', peer, 3);
  await f.write(peer, f.report);
  f.store.answerQuestion(f.question, ['Staging'], 'button', 4);
  return { ...f, peer };
}

function externalDelivery(
  f: Awaited<ReturnType<typeof fixture>>,
  invoke: NeoTodoRunnerDeps['invoke'],
  warn: (error: unknown) => void = (error) => {
    throw error;
  }
) {
  return createNeoQuestionAnswerDelivery(
    f.store,
    new NeoTodoSessionRepository(f.db),
    invoke,
    async () => {},
    warn
  );
}

test('an external answer claimed before a crash leaves the idle step with Neo', async () => {
  const f = await externalFixture();
  try {
    const [route] = f.store.questionAnswers.pending(f.question.id);
    const { adapter, id, daemon } = route.sourceSession;
    const key = neoDerivedId(JSON.stringify([route.id, adapter, id, daemon]));
    expect(f.store.questionAnswers.claim(route.id, key)).toBe(true);
    const sessions = new NeoTodoSessionRepository(f.db);
    sessions.recordLive('todo', 'done', undefined);
    f.store.updateTodo(f.store.getTodo('todo')!, { instruction: 'Publish the report.' }, 5);
    const calls: string[] = [];
    await externalDelivery(f, async (_caller, name) => {
      calls.push(name);
      return { kind: 'completed', value: { ok: false, reason: 'not_found' } };
    })();
    expect(calls).toEqual(['work.read']);
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending', receipt: key }] });
    const { todo, facts } = sessions.neoStepFacts().steps.find(({ todo }) => todo.id === 'todo')!;
    expect(nextStepOwner({ ...facts, todo, now: 5 })).toMatchObject({
      owner: 'neo',
      reason: 'idle_worker',
    });
  } finally {
    f.db.close();
  }
});

test.each([
  { delivered: true },
  { delivered: false },
  { delivered: false, queuedSubmissionId: 'accepted-queue' },
])('an accepted external answer releases its hold once: %j', async (delivery) => {
  const f = await externalFixture();
  const sent: unknown[] = [];
  const flush = externalDelivery(f, async (_caller, name, input) => {
    expect(name).toBe('work.send');
    expect(input.ref).toMatchObject({ adapter: 'codex-desktop', id: 'worker' });
    expect(input.message).toContain('Staging');
    sent.push(input);
    return { kind: 'completed', value: { ok: true, value: delivery } };
  });
  try {
    await flush();
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
    await flush();
    expect(f.store.getTodo('todo')).toMatchObject({ state: 'doing', blockedBy: null });
    expect(sent).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

test.each([
  { reason: 'not_delivered', notSent: true },
  { reason: 'not_open' },
  { reason: 'not_found' },
  { reason: 'busy' },
])('a definite external refusal retries without releasing the hold: %j', async (failure) => {
  const f = await externalFixture();
  let attempts = 0;
  const flush = externalDelivery(f, async (_caller, name) => {
    expect(name).toBe('work.send');
    return {
      kind: 'completed',
      value:
        ++attempts === 1
          ? { ok: false, detail: 'Synthetic refusal', ...failure }
          : { ok: true, value: { delivered: true } },
    };
  });
  try {
    await flush();
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
    expect(f.store.getTodo('todo')?.state).toBe('doing');
    await flush();
    expect(attempts).toBe(2);
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
    expect(f.store.getTodo('todo')?.state).toBe('doing');
  } finally {
    f.db.close();
  }
});

test.each(
  ['lost-reply', 'not_delivered', 'unconfirmed'].flatMap((mode) =>
    [1000, 100000].map((peerAt) => ({ mode, peerAt }))
  )
)(
  'an uncertain external answer reconciles across restart and skew without resending: %j',
  async ({ mode, peerAt }) => {
    const run = mkdtempSync(join(tmpdir(), 'external-answer-restart-'));
    const path = join(run, 'daemon.db');
    const f = await externalFixture(
      path,
      'Choose the destination for this worker after the pending dependency is resolved'.padEnd(
        80,
        '?'
      )
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10000);
    let sends = 0;
    let message = '';
    let visible = false;
    const warnings: unknown[] = [];
    let reopened: Database | undefined;
    const invoke: NeoTodoRunnerDeps['invoke'] = async (_caller, name, input) => {
      if (name === 'work.send') {
        sends++;
        message = String(input.message);
        if (mode === 'lost-reply') throw new Error('Synthetic reply lost after peer acceptance');
        return {
          kind: 'completed',
          value:
            mode === 'unconfirmed'
              ? {
                  ok: true,
                  value: {
                    delivered: false,
                    unconfirmed: true,
                    receipt: { executionId: 'worker', inputId: 'queued' },
                  },
                }
              : { ok: false, reason: 'not_delivered', detail: 'Reply lost' },
        };
      }
      if (name === 'work.read') {
        const db = reopened ?? f.db;
        if (visible)
          db.prepare(`INSERT OR IGNORE INTO message_search_content
          (kind,source_id,message_id,session_id,message_type,title,body,timestamp)
          VALUES ('codex','accepted','accepted','worker','user','Synthetic',?,?)`).run(
            message,
            peerAt
          );
        const identity = input.input as { adapter: string; marker: string };
        const turn = readWorkInputTurn(db, String(input.sessionId), 'codex', identity.marker);
        return {
          kind: 'completed',
          value: turn
            ? {
                ok: true,
                value: { sessionId: input.sessionId, matchedInput: identity, turns: [turn] },
              }
            : { ok: false, reason: 'not_found', detail: 'No retained match' },
        };
      }
      expect(name).toBe('work.status');
      return {
        kind: 'completed',
        value: {
          ok: true,
          value: {
            status: 'running',
            lastActivityAt: 9,
            recentInputs: recentWorkInputs(
              [
                ...Array.from(
                  { length: 60 },
                  (_, index) => workInput(peerAt - 60 + index, `Before dispatch ${index}`)!
                ),
                workInput(peerAt, visible ? message : 'unrelated answer [worker-answer:other]')!,
                ...Array.from(
                  { length: 160 },
                  (_, index) => workInput(peerAt + 1 + index, `Later input ${index}`)!
                ),
              ],
              input.since as number | undefined
            ),
          },
        },
      };
    };
    try {
      await externalDelivery(f, invoke, (error) => warnings.push(error))();
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
      expect(f.store.getTodo('todo')?.state).toBe('doing');
      f.db.close();
      reopened = new Database(path);
      const store = new NeoAskTodoRepository(reopened);
      const get = createNeoQuestionOperations(store, async () => {}).find(
        (op) => op.name === 'neo.question.get'
      )!;
      const flush = createNeoQuestionAnswerDelivery(
        store,
        new NeoTodoSessionRepository(reopened),
        invoke,
        async () => {},
        (error) => {
          throw error;
        }
      );
      await flush();
      expect(sends).toBe(1);
      expect(store.getTodo('todo')?.state).toBe('doing');
      visible = true;
      await flush();
      await flush();
      expect(await get.execute({ questionId: f.question.id }, { source: 'rpc' })).toMatchObject({
        answerDelivery: [{ state: 'accepted' }],
      });
      expect(store.getTodo('todo')).toMatchObject({ state: 'doing', blockedBy: null });
      expect(sends).toBe(1);
    } finally {
      clock.mockRestore();
      if (reopened) reopened.close();
      else f.db.close();
      rmSync(run, { recursive: true, force: true });
    }
  }
);

test.each(['session', 'adapter', 'marker', 'agent', 'partial', 'missing-echo'])(
  'uncertain delivery retains its hold until exact owned user evidence replaces %s',
  async (bad) => {
    const f = await externalFixture();
    let sends = 0;
    let message = '';
    let valid = false;
    const flush = externalDelivery(f, async (_caller, name, input) => {
      if (name === 'work.send') {
        sends++;
        message = String(input.message);
        return {
          kind: 'completed',
          value: { ok: false, reason: 'not_delivered', detail: 'Acknowledgement lost' },
        };
      }
      const marker = message.split('\n')[0];
      return {
        kind: 'completed',
        value: {
          ok: true,
          value: {
            sessionId: !valid && bad === 'session' ? 'another-worker' : 'worker',
            matchedInput:
              !valid && bad === 'missing-echo'
                ? undefined
                : {
                    adapter: !valid && bad === 'adapter' ? 'claude-code' : 'codex-desktop',
                    marker: !valid && bad === 'marker' ? '[worker-answer:other]' : marker,
                  },
            turns: [
              {
                messageId: 'accepted',
                role: !valid && bad === 'agent' ? 'assistant' : 'user',
                at: 1,
                text: !valid && bad === 'partial' ? `${marker}suffix\nOther input` : message,
              },
            ],
          },
        },
      };
    });
    try {
      await flush();
      await flush();
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
      expect(f.store.getTodo('todo')?.state).toBe('doing');
      expect(sends).toBe(1);
      valid = true;
      await flush();
      await flush();
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
      expect(f.store.getTodo('todo')).toMatchObject({ state: 'doing', blockedBy: null });
      expect(sends).toBe(1);
    } finally {
      f.db.close();
    }
  }
);

test('a button answer never waits for an unrelated unavailable HyperNeo session', async () => {
  const f = await fixture();
  const peer = { ...f.source, id: 'unavailable-peer', daemon: 'synthetic-remote' };
  const sessions = new NeoTodoSessionRepository(f.db);
  const owner = f.store.getMatter('ask')!;
  f.store.openMatter({ ...owner, id: 'other-ask', createdAt: 2 });
  const other = f.store.addTodo(
    'other',
    'other-ask',
    { title: 'Other', doneWhen: 'Done', instruction: null, check: null, named: null },
    2
  );
  sessions.bind(other.id, peer, 3);
  f.store.updateTodo(other, { state: 'doing', startedAt: 3 }, 3);
  const reported = await f.write(peer, { ...f.report, todoId: other.id });
  if (!reported.ok) throw new Error(reported.reason);
  f.store.answerQuestion(reported.question, ['Staging'], 'button', 4);
  let announceTarget!: () => void;
  let announceStale!: () => void;
  let release!: () => void;
  const target = new Promise<void>((resolve) => {
    announceTarget = resolve;
  });
  const stale = new Promise<void>((resolve) => {
    announceStale = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const flush = createNeoQuestionAnswerDelivery(
    f.store,
    sessions,
    async (_caller, _name, input) => {
      if ((input.ref as { id: string }).id !== f.source.id) {
        announceStale();
        await blocked;
        return {
          kind: 'completed',
          value: { ok: false, reason: 'not_delivered', detail: 'Unavailable' },
        };
      }
      announceTarget();
      return {
        kind: 'completed',
        value: { ok: true, value: { delivered: true } },
      };
    },
    async () => {},
    (error) => {
      throw error;
    }
  );
  let run!: NeoAnswerJob;
  const answer = createNeoQuestionOperations(
    f.store,
    (handler) => {
      run = handler;
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) => flush(id)
  ).find((op) => op.name === 'neo.question.answer')!;
  await answer.execute(
    { questionId: f.question.id, answer: ['Staging'] },
    { source: 'rpc', principal: 'local' }
  );
  const [job] = new JobQueueRepository(f.db).dequeue(NEO_ANSWER_JOB);
  const running = run(job, async () => {});
  try {
    expect(await Promise.race([target.then(() => 'target'), stale.then(() => 'stale')])).toBe(
      'target'
    );
    await running;
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
    expect(f.store.getTodo('other')?.state).toBe('doing');
  } finally {
    release();
    await running;
    f.db.close();
  }
});

test.each(['space', 'opencode'])(
  'uncertain %s answers reconcile through supported status evidence without invalid exact lookups',
  async (adapter) => {
    const f = await fixture();
    const peer = { ...f.source, adapter };
    new NeoTodoSessionRepository(f.db).bind('todo', peer, 3);
    await f.write(peer, f.report);
    f.store.answerQuestion(f.question, ['Staging'], 'button', 4);
    let sends = 0;
    let message = '';
    let visible = false;
    const flush = externalDelivery(f, async (_caller, name, input) => {
      if (name === 'work.send') {
        sends++;
        message = String(input.message);
        return {
          kind: 'completed',
          value: { ok: false, reason: 'not_delivered', detail: 'Reply lost' },
        };
      }
      expect(name).toBe('work.status');
      expect(input).toMatchObject({ ref: { adapter, id: 'worker' } });
      return {
        kind: 'completed',
        value: {
          ok: true,
          value: {
            ref: { adapter, id: 'worker' },
            title: 'Worker',
            place: { machine: 'synthetic', folder: '/synthetic', name: 'Synthetic' },
            status: 'running',
            lastActivityAt: 1,
            recentInputs: [workInput(1, visible ? message : 'Unrelated input')!],
          },
        },
      };
    });
    try {
      await flush();
      await flush();
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
      expect(f.store.getTodo('todo')?.state).toBe('doing');
      visible = true;
      await flush();
      await flush();
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
      expect(f.store.getTodo('todo')?.blockedBy).toBeNull();
      expect(sends).toBe(1);
    } finally {
      f.db.close();
    }
  }
);

test('a lost Space answer reconciles after fifty older and 160 later landed inputs', async () => {
  const f = await fixture();
  const peer = { ...f.source, adapter: 'space' };
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10000);
  let sends = 0;
  try {
    new SessionRepository(f.db).createSession({
      id: 'space-worker',
      title: 'Space agent',
      workspacePath: '/synthetic',
      createdAt: new Date(1).toISOString(),
      lastActiveAt: new Date(1).toISOString(),
      status: 'active',
      config: {},
      metadata: {},
    } as Session);
    const put = (id: string, text: string, at: number) =>
      f.db
        .prepare(`INSERT INTO sdk_messages
      (id,session_id,message_type,sdk_uuid,sdk_message,timestamp,send_status,first_block_type)
      VALUES (?,'space-worker','user',?,?,?,'consumed','text')`)
        .run(
          id,
          id,
          JSON.stringify({ type: 'user', message: { role: 'user', content: text } }),
          new Date(at).toISOString()
        );
    for (let n = 0; n < 60; n++) put(`old-${n}`, `Older input ${n}`, 1000 + n);
    new NeoTodoSessionRepository(f.db).bind('todo', peer, 3);
    await f.write(peer, f.report);
    f.store.answerQuestion(f.question, ['Staging'], 'button', 4);
    const flush = externalDelivery(f, async (_caller, name, input) => {
      if (name === 'work.send') {
        sends++;
        put('accepted-answer', String(input.message), 11000);
        for (let n = 0; n < 160; n++) put(`later-${n}`, `Later input ${n}`, 12000 + n);
        return {
          kind: 'completed',
          value: { ok: false, reason: 'not_delivered', detail: 'Acknowledgement lost' },
        };
      }
      expect(name).toBe('work.status');
      return {
        kind: 'completed',
        value: {
          ok: true,
          value: {
            ref: { adapter: 'space', id: 'worker' },
            title: 'Space agent',
            place: { machine: 'synthetic', folder: '/synthetic', name: 'Synthetic' },
            status: 'running',
            lastActivityAt: 12159,
            recentInputs: readHyperneoInputs(
              f.db,
              'space-worker',
              input.since as number | undefined
            ),
          },
        },
      };
    });
    await flush();
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
    expect(
      readHyperneoInputs(f.db, 'space-worker', 0).every((input) =>
        input.text.startsWith('Older input')
      )
    ).toBe(true);
    await flush();
    await flush();
    expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
    expect(f.store.getTodo('todo')?.blockedBy).toBeNull();
    expect(sends).toBe(1);
  } finally {
    clock.mockRestore();
    f.db.close();
  }
});

test.each(['hyperneo', 'codex-desktop'])(
  'a queued %s answer stays pending until native admission',
  async (adapter) => {
    const f = adapter === 'hyperneo' ? await fixture() : await externalFixture();
    if (adapter === 'hyperneo') f.store.answerQuestion(f.question, ['Staging'], 'chat', 4);
    const ref = { adapter, id: 'worker' };
    const inputs = new WorkDeliveryInputRepository(f.db);
    let inputId = '';
    let sends = 0;
    const flush = externalDelivery(f, async (_caller, name, input) => {
      expect(name).toBe('work.send');
      sends++;
      inputId = await inputs.accept(
        'todo',
        'session:neo',
        { verb: 'send', ref },
        String(input.message),
        Date.now()
      );
      return { kind: 'completed', value: { ok: true, value: { delivered: false, inputId } } };
    });
    try {
      await flush();
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
      await flush();
      expect(sends).toBe(1);
      expect(f.store.getTodo('todo')?.state).toBe('doing');
      await inputs.recordOutcome(inputId, { ref, delivery: { delivered: true } }, Date.now());
      await flush();
      expect(sends).toBe(1);
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
      expect(f.store.getTodo('todo')?.state).toBe('doing');
    } finally {
      f.db.close();
    }
  }
);

test.each([true, false])(
  'a failed queued answer retries only with proof it was unsent, notSent=%s',
  async (notSent) => {
    const f = await externalFixture();
    const ref = { adapter: 'codex-desktop', id: 'worker' };
    const inputs = new WorkDeliveryInputRepository(f.db);
    let inputId = '';
    let sends = 0;
    const flush = externalDelivery(f, async (_caller, name, input) => {
      if (name === 'work.send') {
        sends++;
        inputId = await inputs.accept(
          'todo',
          'session:neo',
          { verb: 'send', ref },
          String(input.message),
          Date.now()
        );
        return { kind: 'completed', value: { ok: true, value: { delivered: false, inputId } } };
      }
      expect(name).toBe('work.read');
      return {
        kind: 'completed',
        value: { ok: false, reason: 'not_found', detail: 'No native answer yet' },
      };
    });
    try {
      await flush();
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
      const failure = {
        failure: 'Synthetic refusal or lost acknowledgement',
        reason: 'not_delivered',
        ...(notSent ? { notSent: true as const } : {}),
      };
      await inputs.recordOutcome(inputId, failure, Date.now());
      await flush();
      await flush();
      expect(sends).toBe(notSent ? 2 : 1);
      expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'pending' }] });
      expect(f.store.getTodo('todo')?.state).toBe('doing');
      if (notSent) {
        await inputs.recordOutcome(inputId, { ref, delivery: { delivered: true } }, Date.now());
        await flush();
        expect(await f.read()).toMatchObject({ answerDelivery: [{ state: 'accepted' }] });
      }
    } finally {
      f.db.close();
    }
  }
);

test('a saved answer is confirmed within 200 ms while delivery is blocked', async () => {
  const f = await fixture();
  vi.useFakeTimers();
  try {
    const steps: string[] = [];
    let arrive = () => {};
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    let run!: NeoAnswerJob;
    const operations = createNeoQuestionOperations(
      f.store,
      (handler) => {
        run = handler;
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => {
        await arrived;
        steps.push('delivered');
      }
    );
    const answer = operations.find((op) => op.name === 'neo.question.answer')!;
    let receipt: unknown;
    void answer
      .execute(
        { questionId: f.question.id, answer: ['Staging'] },
        { source: 'rpc', principal: 'local' }
      )
      .then((result) => {
        receipt = result;
      });
    await vi.advanceTimersByTimeAsync(200);
    expect(f.store.getQuestion(f.question.id)?.answer).toEqual(['Staging']);
    const [job] = new JobQueueRepository(f.db).dequeue(NEO_ANSWER_JOB);
    expect(receipt).toMatchObject({ ok: true, accepted: true, jobId: job.id });
    expect(steps).toEqual([]);
    const delivery = run(job, async () => {
      steps.push('told');
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(steps).toEqual(['told']);
    arrive();
    await delivery;
    expect(steps).toEqual(['told', 'delivered']);
  } finally {
    vi.useRealTimers();
    f.db.close();
  }
});

test.each(['current', 'changed', 'unavailable', 'replaced check'])(
  'a queued standalone answer survives restart and verifies the head before approval (%s)',
  async (head) => {
    const dir = mkdtempSync(join(tmpdir(), 'answer-'));
    const file = join(dir, 'answers.db');
    const f = await fixture(file);
    let db = f.db;
    try {
      const card = f.store.askQuestion(
        'standalone',
        { sessionId: 'neo' },
        {
          kind: 'choice',
          text: 'Accept?',
          options: ['Accept', 'Decline'],
          multiple: false,
          noLabel: null,
          yesLabel: null,
          retireWhen: { pack: 'test', kind: 'head', params: { head: 'first' } },
        },
        Date.now()
      );
      let run!: NeoAnswerJob;
      let checks = 0;
      const operations = (store: NeoAskTodoRepository) =>
        createNeoQuestionOperations(
          store,
          (handler) => {
            run = handler;
          },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          () => [
            {
              id: 'test',
              cardPolicy: () => ({
                kind: 'standalone',
                match: () => null,
                verify: async () => {
                  checks++;
                  if (head === 'unavailable' && checks <= 4)
                    return { kind: 'reject', reason: 'head unreadable' };
                  return head === 'changed'
                    ? { kind: 'reject', reason: 'head changed', retire: true }
                    : null;
                },
              }),
            },
          ]
        );
      const answer = operations(f.store).find((op) => op.name === 'neo.question.answer')!;
      const press = () =>
        answer.execute(
          { questionId: card.id, answer: 'Accept' },
          { source: 'rpc', principal: 'local' }
        );
      expect(await press()).toMatchObject({
        ok: true,
        accepted: true,
        question: { state: 'open', answer: null },
      });
      expect(await press()).toMatchObject({ ok: false });
      expect(checks).toBe(0);
      db.close();
      db = new Database(file);
      const store = new NeoAskTodoRepository(db);
      const retry = operations(store).find((op) => op.name === 'neo.question.answer')!;
      const jobs = new JobQueueRepository(db);
      const told = vi.fn(async () => {});
      if (head === 'replaced check') {
        db.prepare(
          "UPDATE neo_questions SET retire_when_json = json_set(retire_when_json, '$.params.head', 'second') WHERE id = ?"
        ).run(card.id);
        const processor = new JobQueueProcessor(jobs);
        processor.register(NEO_ANSWER_JOB, (job) => run(job, told));
        await processor.tick();
        await processor.stop();
        expect(jobs.listJobs({ queue: NEO_ANSWER_JOB })).toMatchObject([
          { status: 'dead', error: expect.stringContaining('card_policy_changed') },
        ]);
        expect(checks).toBe(0);
      }
      if (head === 'unavailable') {
        for (let attempt = 1; attempt <= 4; attempt++) {
          const [failed] = jobs.dequeue(NEO_ANSWER_JOB);
          await expect(run(failed, told)).rejects.toThrow('head unreadable');
          const result = jobs.fail(failed.id, 'head unreadable', failed.claimToken);
          expect(result?.status).toBe(attempt === 4 ? 'dead' : 'pending');
          if (attempt < 4) jobs.reschedulePending(failed.id, 0);
        }
      }
      if (head === 'unavailable' || head === 'replaced check') {
        expect(store.getQuestion(card.id)).toMatchObject({ state: 'open', answer: null });
        expect(told).not.toHaveBeenCalled();
        expect(
          await retry.execute(
            { questionId: card.id, answer: 'Accept' },
            { source: 'rpc', principal: 'local' }
          )
        ).toMatchObject({ ok: true, accepted: true });
      }
      const [job] = jobs.dequeue(NEO_ANSWER_JOB);
      await run(job, told);
      jobs.complete(job.id);
      expect(checks).toBe(head === 'unavailable' ? 5 : 1);
      const current = head !== 'changed';
      expect(store.getQuestion(card.id)).toMatchObject(
        current ? { state: 'answered', answer: ['Accept'] } : { state: 'retired', answer: null }
      );
      expect(told).toHaveBeenCalledTimes(current ? 1 : 0);
      expect(jobs.dequeue(NEO_ANSWER_JOB)).toEqual([]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
