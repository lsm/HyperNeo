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

test('a question whose input opens a new ask must state its source plan', async () => {
  const missing = await received('Carry out the plan');
  expect(await invoke('neo.question.ask', { ...question, input: missing })).toMatchObject({
    value: { ok: false, reason: expect.stringMatching(/^source_plan_required:/) },
  });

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

  const none = await invoke('neo.question.ask', {
    ...question,
    input: await received('Which typo?'),
    sourcePlan: null,
  });
  const noneAsk = (none as { value: { question: { askId: string } } }).value.question.askId;
  expect(service.todos.getMatter(noneAsk)?.sourcePlan).toBeNull();
});
