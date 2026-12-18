import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import { pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { createNeoOperations, createNeoService } from '../../helpers/neo-service.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';

const conversationId = '10000000-0000-4000-8000-000000000003';
const sessionId = `neo:${conversationId}`;
const human: OperationCaller = { source: 'rpc', principal: 'local' };
const neo: OperationCaller = { source: 'mcp', sessionId, role: 'neo' };
let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
const invoke = (name: string, input: unknown, caller = neo) =>
  invokeOperation(createOperationRegistry(createNeoOperations(service)), name, input, caller);
const question = { kind: 'reply', text: 'Which draft?', retireWhen: pendingTodoCheck };

async function received(content: string) {
  const id = crypto.randomUUID();
  await invoke('neo.message.send', { sessionId, requestId: id, content }, human);
  const repo = db.getSDKMessageRepo();
  repo.updateMessageStatus([repo.findMessageIdByUuid(sessionId, id)!], 'consumed');
  return id;
}

beforeEach(async () => {
  db = await createTestDb();
  await db.createSession(createTestSession(sessionId));
  service = createNeoService(
    db,
    { getCachedSession: mock(() => undefined) } as unknown as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  service.deliverForward = async () => {};
  service.repo.reserveBinding({ sessionId, kind: 'neo', projectId: null });
});
afterEach(() => {
  service.dispose();
  db.close();
});

test.each([undefined, null])(
  'a question on an unbound input publishes a standalone reply with sourcePlan %s',
  async (sourcePlan) => {
    const input = await received('Which draft should we keep?');
    const asked = await invoke('neo.question.ask', { ...question, input, sourcePlan });
    expect(asked).toMatchObject({ value: { ok: true, question: { sessionId } } });
    const card = (asked as { value: { question: { id: string } } }).value.question;
    expect(service.todos.listOpenMatters()).toEqual([]);
    expect(await invoke('neo.publication.read', { conversationId }, human)).toMatchObject({
      value: {
        items: [
          {
            shortText: expect.stringContaining('I replied · View card'),
            cardReply: { sourceMessageIds: [input], questionId: card.id },
          },
        ],
      },
    });
  }
);

test('a standalone card keeps its single origin and binds the current turn batch', async () => {
  const first = await received('First draft note');
  const second = await received('Second draft note');
  const earlier = await received('Earlier draft note');
  const asked = await invoke(
    'neo.question.ask',
    { ...question, input: first },
    { ...neo, consumedInputIds: [first, second] }
  );
  const card = (asked as { value: { question: { id: string } } }).value.question;
  expect(service.todos.getQuestion(card.id)?.inputMessageId).toBe(first);
  await invoke(
    'neo.question.ask',
    { ...question, input: earlier, text: 'Older draft note?' },
    { ...neo, consumedInputIds: [first, second] }
  );
  const page = (await invoke('neo.publication.read', { conversationId }, human)) as {
    value: { items: { cardReply?: { sourceMessageIds: string[]; questionId: string } }[] };
  };
  expect(page.value.items.map((row) => row.cardReply?.sourceMessageIds)).toEqual([
    [first, second].sort(),
    [earlier],
  ]);
});

test('a standalone reply skips a batch answer to another matter card', async () => {
  service.todos.openMatter({
    id: 'other',
    title: 'Other',
    request: 'Other matter',
    sessionId,
    projectId: null,
    originMessageId: null,
    createdAt: 1,
  });
  const other = (await invoke('neo.question.ask', {
    ...question,
    askId: 'other',
    kind: 'choice',
    options: ['Keep', 'Drop'],
  })) as { value: { question: { id: string } } };
  const answer = crypto.randomUUID();
  await invoke(
    'neo.message.send',
    {
      sessionId,
      requestId: answer,
      content: 'Keep',
      replyTo: { kind: 'question', id: other.value.question.id },
    },
    human
  );
  const repo = db.getSDKMessageRepo();
  repo.updateMessageStatus([repo.findMessageIdByUuid(sessionId, answer)!], 'consumed');
  const first = await received('First draft note');
  const second = await received('Second draft note');
  const standalone = (await invoke(
    'neo.question.ask',
    { ...question, input: first },
    { ...neo, consumedInputIds: [first, answer, second] }
  )) as { value: { question: { id: string } } };
  const page = (await invoke('neo.publication.read', { conversationId }, human)) as {
    value: { items: { cardReply?: { sourceMessageIds: string[]; questionId: string } }[] };
  };
  expect(page.value.items.at(-1)?.cardReply).toMatchObject({
    questionId: standalone.value.question.id,
    sourceMessageIds: [first, second].sort(),
  });
});

test.each([
  { pack: 'core', kind: 'human_confirmed', params: { questionId: 'approval' } },
  { pack: 'core', kind: 'goal_step', params: { stepId: 'step', doneWhen: 'Finished' } },
])('a standalone question refuses a matter-only retirement check: %j', async (retireWhen) => {
  const input = await received('Which draft should we keep?');
  expect(await invoke('neo.question.ask', { ...question, input, retireWhen })).toMatchObject({
    value: { ok: false, reason: expect.stringMatching(/^retire_when_needs_matter:/) },
  });
  expect(service.todos.listOpenMatters()).toEqual([]);
  expect(service.todos.standaloneQuestions()).toEqual([]);
  expect(await invoke('neo.publication.read', { conversationId }, human)).toMatchObject({
    value: { items: [] },
  });
});

test('a question with a source plan still opens an ask', async () => {
  const input = await received('Carry out docs/plan.md');
  const asked = await invoke('neo.question.ask', {
    ...question,
    input,
    sourcePlan: 'https://example.test/plan',
  });
  expect(asked).toMatchObject({ value: { ok: true } });
  const askId = (asked as { value: { question: { askId: string } } }).value.question.askId;
  expect(service.todos.getMatter(askId)?.sourcePlan).toBe('https://example.test/plan');
  expect(await invoke('neo.question.ask', { ...question, input, sourcePlan: null })).toMatchObject({
    value: { ok: false, reason: expect.stringMatching(/^source_plan_fixed:/) },
  });
});

test('a question with a todo still opens an ask and requires its source plan', async () => {
  const input = await received('Which typo?');
  const linked = { ...question, input, todoId: 'closed-todo' };
  expect(await invoke('neo.question.ask', linked)).toMatchObject({
    value: { ok: false, reason: expect.stringMatching(/^source_plan_required:/) },
  });
  expect(await invoke('neo.question.ask', { ...linked, sourcePlan: null })).toMatchObject({
    value: { ok: true, question: { askId: expect.any(String) } },
  });
  expect(service.todos.listOpenMatters()).toHaveLength(1);
});
