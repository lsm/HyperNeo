import { z } from 'zod';
import { WorkRefSchema } from '../../../../src/lib/drivers/types.ts';
import { pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import { createNeoService } from '../../helpers/neo-service.ts';
import { createNeoOperations } from '../../helpers/neo-service.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  defineOperation,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';

const conversationId = '10000000-0000-4000-8000-000000000002';
const sessionId = `neo:${conversationId}`;
const human: OperationCaller = { source: 'rpc', principal: 'local' };
const neo: OperationCaller = { source: 'mcp', sessionId, role: 'neo' };
let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
const invoke = (name: string, input: unknown, caller = neo) =>
  invokeOperation(createOperationRegistry(createNeoOperations(service)), name, input, caller);
const publication = { requestId: 'one', text: 'Ready', details: 'The comparison is ready.' };
const question = {
  askId: 'work',
  kind: 'choice',
  options: ['Use the short comparison'],
  text: 'Which comparison?',
};
async function received(kind = 'human', target = sessionId, consumed = true) {
  const id = crypto.randomUUID();
  if (kind === 'human' && target === sessionId)
    await invoke(
      'neo.message.send',
      { sessionId, requestId: id, content: 'Compare the synthetic drafts.' },
      human
    );
  else {
    if (target !== sessionId) await db.createSession(createTestSession(target));
    db.getSDKMessageRepo().saveUserMessage(
      target,
      {
        type: 'user',
        uuid: id,
        session_id: target,
        parent_tool_use_id: null,
        inputKind: kind,
        message: { role: 'user', content: 'Synthetic note' },
      } as import('@hyperneo/shared/sdk').SDKUserMessage,
      'enqueued'
    );
  }
  if (consumed) {
    const repo = db.getSDKMessageRepo();
    repo.updateMessageStatus([repo.findMessageIdByUuid(target, id)!], 'consumed');
  }
  return id;
}
function setStatus(
  id: string,
  status: 'deferred' | 'enqueued' | 'submitted' | 'consumed' | 'failed'
) {
  const repo = db.getSDKMessageRepo();
  repo.updateMessageStatus([repo.findMessageIdByUuid(sessionId, id)!], status);
}
const messageStatus = async (id: string) =>
  (
    (await invoke('neo.conversation.asks.read', { conversationId }, human)) as {
      value: { items: { requestId: string; messageStatus: string }[] };
    }
  ).value.items.find((ask) => ask.requestId === id)?.messageStatus;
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
  service.todos.openMatter({
    id: 'work',
    projectId: null,
    sessionId,
    originMessageId: null,
    title: 'Compare',
    request: 'Compare drafts',
    createdAt: 1,
  });
});
afterEach(() => {
  service.dispose();
  db.close();
});

test('a publication explicitly answers exactly the named received human inputs', async () => {
  const ids = await Promise.all([received(), received(), received()]);
  const replyTo = [ids[0], ids[2]];
  expect(await invoke('neo.publication.publish', { ...publication, replyTo })).toMatchObject({
    value: { accepted: true, publication: { replyTo } },
  });
  for (const id of ids)
    expect(
      service.publications.toldSince(conversationId, { sessionId, messageId: id }, '1970-01-01')
    ).toBe(replyTo.includes(id));
  expect(await invoke('neo.publication.publish', { ...publication, replyTo })).toMatchObject({
    value: { accepted: true, created: false },
  });
});

test('questions retain explicit human references without marking them answered', async () => {
  const id = await received();
  expect(
    await invoke('neo.question.ask', { retireWhen: pendingTodoCheck, ...question, replyTo: [id] })
  ).toMatchObject({
    value: { ok: true, question: { replyTo: [id] } },
  });
  expect(service.sessions.getCachedSession).not.toHaveBeenCalled();
  expect(service.publications.list(conversationId)).toMatchObject([
    { cardReply: { sourceMessageIds: [id], askId: 'work' } },
  ]);
  expect(service.publications.list(conversationId)?.[0].replyTo).toBeUndefined();
  const stored = service.todos.listQuestions('work')[0];
  expect(await invoke('neo.question.get', { questionId: stored.id })).toMatchObject({
    value: { ok: true, question: { replyTo: [id] } },
  });
  expect(service.todos.getQuestion(stored.id)).toMatchObject({ replyTo: [id] });
  expect(
    service.publications.toldSince(conversationId, { sessionId, messageId: id }, '1970-01-01')
  ).toBe(false);
});

test('question cards bind every consumed human input from the turn and reject unconsumed ones', async () => {
  const first = await received();
  const second = await received();
  const queued = await received('human', sessionId, false);
  expect(
    await invoke(
      'neo.question.ask',
      { retireWhen: pendingTodoCheck, ...question, text: 'Unconsumed comparison?' },
      { ...neo, consumedInputIds: [queued] }
    )
  ).toMatchObject({ value: { ok: true } });
  expect(service.publications.list(conversationId)).toHaveLength(0);
  expect(
    await invoke(
      'neo.question.ask',
      { retireWhen: pendingTodoCheck, ...question },
      { ...neo, consumedInputIds: [first, second] }
    )
  ).toMatchObject({ value: { ok: true } });
  expect(service.publications.list(conversationId)).toMatchObject([
    { cardReply: { sourceMessageIds: [first, second].sort() } },
  ]);
});

test('question cards keep a >100-message turn within the publication source limit', async () => {
  const ids: string[] = [];
  for (let index = 0; index < 101; index++) ids.push(await received());
  expect(
    await invoke(
      'neo.question.ask',
      { retireWhen: pendingTodoCheck, ...question },
      { ...neo, consumedInputIds: ids }
    )
  ).toMatchObject({ value: { ok: true } });
  const sources = service.publications.list(conversationId)?.[0]?.cardReply?.sourceMessageIds;
  expect(sources).toHaveLength(100);
  expect(sources).toEqual(ids.slice(-100).sort());
});

test.each(['unknown', 'foreign', 'system', 'task', 'failed'])(
  'publish rejects a %s reference while question.ask omits it',
  async (kind) => {
    const id =
      kind === 'unknown'
        ? crypto.randomUUID()
        : await received(
            kind === 'failed' || kind === 'foreign' ? 'human' : kind,
            kind === 'foreign' ? 'ordinary' : sessionId,
            kind !== 'failed'
          );
    if (kind === 'failed') setStatus(id, 'failed');
    expect(
      await invoke('neo.publication.publish', { ...publication, replyTo: [id] })
    ).toMatchObject({ value: { accepted: false, reason: 'unknown_reply_target' } });
    expect(
      await invoke('neo.question.ask', { retireWhen: pendingTodoCheck, ...question, replyTo: [id] })
    ).toMatchObject({
      value: { ok: true, question: { replyTo: [] } },
    });
    expect(service.publications.list(conversationId)).toHaveLength(0);
    expect(service.todos.listQuestions('work')).toHaveLength(1);
  }
);

test.each(['deferred', 'enqueued', 'submitted'] as const)(
  'a %s human message can be acknowledged and then answered before it is delivered',
  async (status) => {
    const id = await received('human', sessionId, false);
    setStatus(id, status);
    const ack = { requestId: 'ack', text: 'On it.', progress: true, replyTo: [id] };
    expect(await invoke('neo.publication.publish', ack)).toMatchObject({
      value: { accepted: true, created: true, publication: { replyTo: [id], workOn: true } },
    });
    expect(db.getSDKMessageRepo().getUserSendStatus(sessionId, id)).toBe(status);
    expect(await messageStatus(id)).toBe('queued');

    setStatus(id, 'consumed');
    expect(await messageStatus(id)).toBe('acknowledged');
    expect(
      await invoke('neo.publication.publish', { ...publication, replyTo: [id] })
    ).toMatchObject({ value: { accepted: true, publication: { replyTo: [id] } } });
    expect(await messageStatus(id)).toBe('answered');
  }
);

test('question.ask still omits a queued human reference', async () => {
  const id = await received('human', sessionId, false);
  expect(
    await invoke('neo.question.ask', { retireWhen: pendingTodoCheck, ...question, replyTo: [id] })
  ).toMatchObject({ value: { ok: true, question: { replyTo: [] } } });
});

test('new publishes reject triggerId while legacy publications keep it readable', async () => {
  expect(
    await invoke('neo.publication.publish', { ...publication, triggerId: 'human:old' })
  ).toMatchObject({ kind: 'failed', code: 'invalid_input' });
  const publicationId = crypto.randomUUID();
  expect(
    service.publications.append({
      conversationId,
      publicationId,
      shortText: 'Old',
      fullText: 'Legacy',
      links: [],
      triggerId: 'human:old',
    })
  ).toMatchObject({ accepted: true });
  expect(service.publications.get(conversationId, publicationId)).toMatchObject({
    triggerId: 'human:old',
  });
});

test('a publication without replyTo answers nothing while an input is processed', async () => {
  const id = await received();
  await db.updateSession(sessionId, {
    processingState: JSON.stringify({ status: 'processing', messageId: id }),
  });
  expect(await invoke('neo.publication.publish', publication)).toMatchObject({
    value: { accepted: true },
  });
  expect(service.publications.list(conversationId)?.[0].replyTo).toBeUndefined();
  expect(
    service.publications.toldSince(conversationId, { sessionId, messageId: id }, '1970-01-01')
  ).toBe(false);
});

test('a publication without replyTo answers none of the inputs consumed in the turn', async () => {
  const first = await received();
  const second = await received();
  const foreign = crypto.randomUUID();
  await db.updateSession(sessionId, {
    processingState: JSON.stringify({
      status: 'processing',
      messageId: second,
      messageIds: [first, second, foreign],
    }),
  });
  expect(await invoke('neo.publication.publish', publication)).toMatchObject({
    value: { accepted: true },
  });
  expect(service.publications.list(conversationId)?.[0].replyTo).toBeUndefined();
  for (const id of [first, second])
    expect(
      service.publications.toldSince(conversationId, { sessionId, messageId: id }, '1970-01-01')
    ).toBe(false);
});

test('an explicit replyTo answers only its named input while another is processed', async () => {
  const chosen = await received();
  const processing = await received();
  await db.updateSession(sessionId, {
    processingState: JSON.stringify({ status: 'processing', messageId: processing }),
  });
  expect(
    await invoke('neo.publication.publish', { ...publication, replyTo: [chosen] })
  ).toMatchObject({ value: { accepted: true, publication: { replyTo: [chosen] } } });
  expect(
    service.publications.toldSince(conversationId, { sessionId, messageId: chosen }, '1970-01-01')
  ).toBe(true);
  expect(
    service.publications.toldSince(
      conversationId,
      { sessionId, messageId: processing },
      '1970-01-01'
    )
  ).toBe(false);
  await db.updateSession(sessionId, {
    processingState: JSON.stringify({ status: 'idle' }),
  });
  expect(
    await invoke('neo.publication.publish', { ...publication, requestId: 'two' })
  ).toMatchObject({ value: { accepted: true } });
  expect(service.publications.list(conversationId)?.[1].replyTo).toBeUndefined();
});

test('publish rejects a mixed replyTo while question.ask keeps the received id', async () => {
  const replyTo = [await received(), crypto.randomUUID()];
  expect(await invoke('neo.publication.publish', { ...publication, replyTo })).toMatchObject({
    value: { accepted: false, reason: 'unknown_reply_target' },
  });
  expect(
    await invoke('neo.question.ask', { retireWhen: pendingTodoCheck, ...question, replyTo })
  ).toMatchObject({
    value: { ok: true, question: { replyTo: [replyTo[0]] } },
  });
  expect(service.publications.list(conversationId)).toHaveLength(1);
  expect(service.todos.listQuestions('work')).toHaveLength(1);
});

test('publication session validation uses the existing adapter lookup for external sessions', async () => {
  const read = mock(({ ref }: { ref: { adapter: string; id: string } }) =>
    ref.id === 'known'
      ? {
          ok: true,
          value: {
            ref,
            title: 'External worker',
            place: { machine: 'synthetic', name: 'Synthetic' },
            status: 'running',
            lastActivityAt: 1,
          },
        }
      : { ok: false, reason: 'not_found' }
  );
  service.sessions.getOperationRegistry = () =>
    createOperationRegistry([
      defineOperation({
        name: 'work.status',
        description: 'Synthetic adapter read',
        inputSchema: z.object({ ref: WorkRefSchema }),
        resultSchema: z.unknown(),
        execute: read,
      }),
    ]);
  expect(
    await invoke('neo.publication.publish', { ...publication, session: 'codex-desktop:missing' })
  ).toMatchObject({
    value: {
      accepted: false,
      reason: 'unknown_session',
      detail: 'Unknown session: codex-desktop:missing',
    },
  });
  expect(
    await invoke('neo.publication.publish', { ...publication, session: 'codex-desktop:known' })
  ).toMatchObject({
    value: { accepted: true, publication: { session: 'codex-desktop:known' } },
  });
  expect(read).toHaveBeenLastCalledWith(
    { ref: { adapter: 'codex-desktop', id: 'known' } },
    { source: 'internal' }
  );
});

test.each(['unreachable', 'execution_failed'])(
  'session lookup %s is retryable and is not unknown_session',
  async (failure) => {
    service.sessions.getOperationRegistry = () =>
      createOperationRegistry([
        defineOperation({
          name: 'work.status',
          description: 'Synthetic unavailable adapter',
          inputSchema: z.object({ ref: WorkRefSchema }),
          resultSchema: z.unknown(),
          execute: () => {
            if (failure === 'execution_failed') throw new Error('Synthetic adapter failure');
            return { ok: false, reason: failure };
          },
        }),
      ]);
    expect(
      await invoke('neo.publication.publish', { ...publication, session: 'codex-desktop:known' })
    ).toMatchObject({
      value: {
        accepted: false,
        reason: 'session_lookup_failed',
        detail: expect.stringContaining('codex-desktop:known'),
      },
    });
    expect(service.publications.list(conversationId)).toHaveLength(0);
  }
);
