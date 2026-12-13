import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { subscribeToStructuredLogs, type Session, type StructuredLogEvent } from '@hyperneo/shared';
import {
  admitNeoIntake,
  neoIntakeMessage,
  createNeoIntakeOperation,
  requireNeoIntakeTarget,
  requireNeoRootTarget,
} from '../../../../src/lib/neo/intake.ts';
import { createNeoOperations } from '../../helpers/neo-service.ts';
import type { NeoService } from '../../../../src/lib/neo/service.ts';
import { createNeoPublicationOperation } from '../../../../src/lib/neo/publication-operation.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { MESSAGE_DELIVERY } from '../../../../src/lib/job-queue-constants.ts';
import type { Database } from '../../../../src/storage/database.ts';
import { NeoConversationAskRepository } from '../../../../src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { createNeoTables } from '../../../../src/storage/schema/neo.ts';
import { runMigration283 } from '../../../../src/storage/schema/m283-neo-work-origins.ts';
import { runMigration289 } from '../../../../src/storage/schema/m289-neo-conversation-asks.ts';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db.ts';

const human: OperationCaller = { source: 'rpc', principal: 'local' };
const input = {
  sessionId: 'neo:10000000-0000-4000-8000-000000000001',
  requestId: 'c706b610-7d48-46d7-a0dd-397d09c070fe',
  content: 'What is happening with project A?',
};
const target = { id: input.sessionId, status: 'active' as const, config: {} };
const binding = { sessionId: input.sessionId, projectId: null, kind: 'neo' as const };

describe('Neo intake gates', () => {
  test.each(['live_voice', 'dictation', 'text'] as const)(
    'intake keeps %s as source without freezing reply speech',
    (inputMode) => {
      for (const speech of [true, false, undefined]) {
        const message = neoIntakeMessage({ ...input, inputMode, speech });
        expect(JSON.stringify(message.message.content)).toContain(`[input: ${inputMode}]`);
        expect(JSON.stringify(message.message.content)).not.toContain('speech:');
        expect(JSON.stringify(message.message.content)).not.toContain('neo.speech.say');
        expect(JSON.stringify(message.message.content)).not.toContain('[listening:');
        expect(message.humanContent).toEqual([{ type: 'text', text: input.content }]);
      }
    }
  );
  test.each([
    { source: 'mcp', role: 'neo', sessionId: input.sessionId },
    { source: 'rpc' },
    { source: 'rpc', principal: 'remote' },
    { source: 'internal', principal: 'local' },
  ] satisfies OperationCaller[])('rejects nonhuman intake: %j', (caller) => {
    expect(admitNeoIntake(input, caller)).toEqual({
      reason: { ok: false, reason: 'Only the human can submit a Neo ask.' },
    });
  });
  test('admits the local human without treating the caller session as the target', () => {
    expect(admitNeoIntake(input, { ...human, sessionId: 'unrelated' })).toEqual({ value: input });
    expect(requireNeoIntakeTarget(input, binding, target)).toEqual({ value: target });
  });
  test.each([
    { candidate: null, session: target },
    { candidate: { ...binding, kind: 'worker' as const }, session: target },
    { candidate: { ...binding, sessionId: 'other' }, session: target },
    { candidate: binding, session: null },
    { candidate: binding, session: { ...target, id: 'other' } },
    { candidate: binding, session: { ...target, status: 'archived' as const } },
  ])('rejects unavailable or noncoordinator targets: %j', ({ candidate, session }) => {
    expect(requireNeoIntakeTarget(input, candidate, session)).toHaveProperty('reason.ok', false);
  });
  test('retargets an admitted ask to the live root session', () => {
    type Session = Parameters<typeof requireNeoRootTarget>[2];
    const root = target as Session;
    const holder = { sessionId: 'neo:old-root', projectId: null, kind: 'neo' as const };
    const admitted = {
      binding: holder,
      target: { ...root!, id: holder.sessionId },
      conversationId: 'c',
    };
    expect(requireNeoRootTarget(admitted, binding, root)).toEqual({
      value: { binding, target: root, conversationId: 'c' },
    });
    for (const [owner, session] of [
      [null, root],
      [binding, null],
      [binding, { ...root!, id: 'other' }],
      [binding, { ...root!, status: 'archived' as const }],
    ] as const)
      expect(requireNeoRootTarget(admitted, owner, session)).toHaveProperty('reason.ok', false);
  });
});

describe('durable Neo intake operation', () => {
  let mailbox: MailboxTestDb;
  let repo: NeoRepository;
  let db: Database;
  let sessions: Map<string, typeof target>;
  beforeEach(() => {
    mailbox = createMailboxTestDb();
    createNeoTables(mailbox.db);
    runMigration283(mailbox.db);
    runMigration289(mailbox.db);
    mailbox.db.prepare('INSERT INTO sessions (id) VALUES (?)').run(input.sessionId);
    repo = new NeoRepository(mailbox.db);
    repo.reserveBinding(binding);
    sessions = new Map([[input.sessionId, target]]);
    db = {
      getDatabase: () => mailbox.db,
      getSDKMessageRepo: () => mailbox.sdkMessageRepo,
      getJobQueueRepo: () => mailbox.jobQueue,
      getSession: (id: string) => sessions.get(id) as Session | undefined,
    } as unknown as Database;
  });
  afterEach(() => mailbox.close());
  function invoke(value: unknown = input, caller = human) {
    return invokeOperation(
      createOperationRegistry([createNeoIntakeOperation(db, repo)]),
      'neo.message.send',
      value,
      caller
    );
  }
  test('timestamps one accepted live input without its content or duplicate retries', async () => {
    const logs: StructuredLogEvent[] = [];
    const unsubscribe = subscribeToStructuredLogs((event) => {
      if (event.message === 'voice.input.accepted') logs.push(event);
    });
    try {
      const voice = { ...input, inputMode: 'live_voice', speech: true };
      await invoke(voice);
      await invoke(voice);
      expect(logs).toHaveLength(1);
      expect(logs[0].metadata).toMatchObject({
        sessionId: input.sessionId,
        messageId: input.requestId,
        atMs: expect.any(Number),
      });
      expect(JSON.stringify(logs)).not.toContain(input.content);
    } finally {
      unsubscribe();
    }
  });
  test('live voice identifies a spoken echo without storing a message', async () => {
    const spoken = () => [{ text: input.content, endedAgoMs: null }];
    const operation = createNeoIntakeOperation(db, repo, undefined, undefined, undefined, spoken);
    const result = await invokeOperation(
      createOperationRegistry([operation]),
      'neo.message.send',
      { ...input, inputMode: 'live_voice' },
      human
    );
    expect(result).toMatchObject({
      value: { ok: false, reason: "live_voice_echo: The microphone heard Neo's own spoken reply." },
    });
    expect(mailbox.sdkRows()).toHaveLength(0);
  });
  test('two microphones sending the same live words store one human message', async () => {
    const second = '7d0f2a54-1c3b-4e8e-9b51-2f6a0c9d4e11';
    const voice = { ...input, inputMode: 'live_voice', speech: true };
    const [first, other] = await Promise.all([
      invoke(voice),
      invoke({ ...voice, requestId: second, content: 'what is happening with project a' }),
    ]);
    expect(first).toMatchObject({ value: { ok: true, created: true } });
    expect(other).toMatchObject({
      value: { ok: true, created: false, requestId: second, messageId: input.requestId },
    });
    expect(mailbox.sdkRows()).toHaveLength(1);
  });
  test('different live words and repeated typed words are separate messages', async () => {
    const ids = ['7d0f2a54-1c3b-4e8e-9b51-2f6a0c9d4e11', '8e1a3b65-2d4c-4f9f-8c62-3a7b1dae5f22'];
    await invoke({ ...input, inputMode: 'live_voice' });
    await invoke({ ...input, requestId: ids[0], inputMode: 'live_voice', content: 'Yes.' });
    await invoke({ ...input, requestId: ids[1], inputMode: 'text', content: 'Yes.' });
    expect(mailbox.sdkRows()).toHaveLength(3);
  });
  test('an archived root session rejects the ask before any write', async () => {
    sessions.set(input.sessionId, { ...target, status: 'archived' as never });
    const registry = createOperationRegistry([createNeoIntakeOperation(db, repo)]);
    expect(await invokeOperation(registry, 'neo.message.send', input, human)).toMatchObject({
      value: { ok: false, reason: 'This Neo conversation is no longer available.' },
    });
    expect(mailbox.sdkRows()).toEqual([]);
    expect(mailbox.rows()).toEqual([]);
  });

  test('registers the operation in the real Neo operation family', () => {
    const registry = createOperationRegistry(
      createNeoOperations({
        db,
        repo,
        installedPacks: () => [],
        packOperations: [],
        speech: { operations: [] },
        publicationOperation: createNeoPublicationOperation({} as never).operation,
      } as unknown as NeoService)
    );
    expect(registry.get('neo.message.send')?.policy?.safetyClass).toBe('human_only');
    expect(registry.get('neo.message.send')?.description).toContain('does not mean');
  });
  test('returns a durable receipt with trusted human provenance before any SDK work', async () => {
    expect(await invoke()).toEqual({
      kind: 'completed',
      value: { ok: true, requestId: input.requestId, messageId: input.requestId, created: true },
    });
    const rows = mailbox.sdkRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session_id: input.sessionId,
      sdk_uuid: input.requestId,
      send_status: 'enqueued',
      origin: null,
    });
    expect(JSON.parse(rows[0].sdk_message)).toMatchObject({
      inputKind: 'human',
      message: {
        content: [
          { type: 'text', text: expect.stringMatching(/^\(local time: [^\n]*\)\n$/) },
          { type: 'text', text: `<human-message id="${input.requestId}">\n\n` },
          { type: 'text', text: input.content },
          { type: 'text', text: '\n\n</human-message>' },
        ],
      },
      humanContent: [{ type: 'text', text: input.content }],
    });
    const jobs = mailbox.jobsByQueue(MESSAGE_DELIVERY);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('pending');
    expect(JSON.parse(jobs[0].payload)).toMatchObject({
      sessionId: input.sessionId,
      messageUuid: input.requestId,
      origin: 'chat',
      released: true,
    });
    expect(repo.listProjects()).toEqual([]);
  });
  test('accepts another concern while the previous delivery remains processing', async () => {
    await invoke();
    const [previous] = mailbox.jobQueue.dequeue(MESSAGE_DELIVERY, 1);
    expect(previous.status).toBe('processing');
    const other = {
      ...input,
      requestId: crypto.randomUUID(),
      content: 'And what about company B?',
    };
    expect(await invoke(other)).toMatchObject({
      kind: 'completed',
      value: { ok: true, requestId: other.requestId },
    });
    expect(mailbox.jobQueue.getJob(previous.id)?.status).toBe('processing');
    expect(mailbox.sdkRows().map((row) => row.sdk_uuid)).toEqual([
      input.requestId,
      other.requestId,
    ]);
    expect(mailbox.jobsByQueue(MESSAGE_DELIVERY)).toHaveLength(2);
    expect(repo.listProjects()).toEqual([]);
  });
  test('a retry whose routing log was lost stays the same root ask', async () => {
    expect(await invoke()).toMatchObject({ value: { ok: true, created: true } });
    expect(await invoke()).toMatchObject({ value: { ok: true, created: false } });
    expect(mailbox.sdkRows().map((row) => row.session_id)).toEqual([input.sessionId]);
  });

  test('same-ID concurrent retries preserve one prompt and one delivery job', async () => {
    const receipts = await Promise.all([invoke(), invoke(), invoke()]);
    expect(receipts.map((receipt) => receipt.kind === 'completed' && receipt.value)).toEqual([
      { ok: true, requestId: input.requestId, messageId: input.requestId, created: true },
      { ok: true, requestId: input.requestId, messageId: input.requestId, created: false },
      { ok: true, requestId: input.requestId, messageId: input.requestId, created: false },
    ]);
    expect(mailbox.sdkRows()).toHaveLength(1);
    expect(mailbox.jobsByQueue(MESSAGE_DELIVERY)).toHaveLength(1);
  });
  test('an identical retry with an input mode returns the idempotent receipt', async () => {
    const voice = { ...input, inputMode: 'dictation' as const };
    expect(await invoke(voice)).toMatchObject({ value: { ok: true, created: true } });
    expect(await invoke(voice)).toMatchObject({
      value: { ok: true, requestId: input.requestId, messageId: input.requestId, created: false },
    });
    expect(mailbox.sdkRows()).toHaveLength(1);
    const stored = JSON.parse(mailbox.sdkRows()[0].sdk_message)
      .message.content.map((block: { text?: string }) => block.text ?? '')
      .join('');
    expect(stored.match(/\[input: dictation\]/g)).toHaveLength(1);
  });

  test('a retry after consumption does not rerun the ask', async () => {
    await invoke();
    const [job] = mailbox.jobQueue.dequeue(MESSAGE_DELIVERY, 1);
    mailbox.jobQueue.complete(job.id, {}, job.claimToken);
    mailbox.db
      .prepare(
        "UPDATE sdk_messages SET send_status = 'consumed', consumed_seq = 1 WHERE sdk_uuid = ?"
      )
      .run(input.requestId);
    expect(await invoke()).toMatchObject({ value: { ok: true, created: false } });
    expect(mailbox.sdkRows()).toHaveLength(1);
    expect(mailbox.jobsByQueue(MESSAGE_DELIVERY)).toHaveLength(1);
    expect(mailbox.jobsByQueue(MESSAGE_DELIVERY)[0].status).toBe('completed');
  });
  test('changed-content retries reject without replacing the original ask', async () => {
    await invoke();
    expect(await invoke({ ...input, content: 'A different request' })).toMatchObject({
      value: { ok: false, reason: 'This request id already belongs to a different ask.' },
    });
    expect(mailbox.sdkRows()).toHaveLength(1);
    expect(mailbox.jobsByQueue(MESSAGE_DELIVERY)).toHaveLength(1);
    expect(JSON.parse(mailbox.sdkRows()[0].sdk_message).humanContent[0].text).toBe(input.content);
  });
  test('preserves photos and attached text; photos alone are accepted', async () => {
    const photo = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
    };
    const content = [photo, { type: 'text', text: '```txt\nnotes from a file\n```' }];
    expect(await invoke({ ...input, content })).toMatchObject({ value: { ok: true } });
    expect(JSON.parse(mailbox.sdkRows()[0].sdk_message).message.content.slice(2, -1)).toEqual(
      content
    );
    expect(
      await invoke({ ...input, requestId: crypto.randomUUID(), content: [photo] })
    ).toMatchObject({ value: { ok: true } });
    expect(mailbox.sdkRows()).toHaveLength(2);
  });
  test('honors an existing manual query setting instead of releasing it silently', async () => {
    sessions.set(input.sessionId, { ...target, config: { queryMode: 'manual' } } as typeof target);
    expect(await invoke()).toMatchObject({ value: { ok: true } });
    expect(mailbox.sdkRows()[0].send_status).toBe('deferred');
    expect(JSON.parse(mailbox.jobsByQueue(MESSAGE_DELIVERY)[0].payload).released).toBe(false);
  });
  test.each([
    { ...input, requestId: 'not-a-uuid' },
    { ...input, content: '' },
    { ...input, content: [] },
    {
      ...input,
      content: [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: 'x'.repeat(5 * 1024 * 1024 + 1),
          },
        },
      ],
    },
  ])('rejects invalid input before writes: %j', async (value) => {
    expect(await invoke(value)).toMatchObject({ kind: 'failed', code: 'invalid_input' });
    expect(mailbox.sdkRows()).toEqual([]);
    expect(mailbox.rows()).toEqual([]);
  });
  test('caller admission precedes target reads or persistence', async () => {
    mailbox.db.exec('DROP TABLE neo_session_bindings');
    expect(
      await invoke(input, { source: 'mcp', role: 'neo', sessionId: input.sessionId })
    ).toMatchObject({ kind: 'failed', code: 'forbidden' });
    expect(mailbox.sdkRows()).toEqual([]);
    expect(mailbox.rows()).toEqual([]);
  });
  test('missing and archived conversations reject before writes', async () => {
    sessions.delete(input.sessionId);
    expect(await invoke()).toMatchObject({ value: { ok: false } });
    sessions.set(input.sessionId, { ...target, status: 'archived' } as typeof target);
    expect(await invoke()).toMatchObject({ value: { ok: false } });
    expect(mailbox.sdkRows()).toEqual([]);
    expect(mailbox.rows()).toEqual([]);
  });
  test('a legacy quoted prompt retried through the operation keeps every stored block', async () => {
    const quotedId = '30000000-0000-4000-8000-000000000001';
    const content = [
      { type: 'text' as const, text: `[message id: ${input.requestId}]` },
      { type: 'text' as const, text: '(local time: Sun 2026-10-18 21:10 EDT)' },
      { type: 'text' as const, text: 'The human replied to the Neo message "Ready?":' },
      { type: 'text' as const, text: 'Ready?' },
      { type: 'text' as const, text: 'Thanks' },
    ];
    const asks = new NeoConversationAskRepository(mailbox.db);
    const conversationId = repo.conversationId();
    asks.append({
      conversationId,
      requestId: quotedId,
      askOrigin: { sessionId: input.sessionId, messageId: quotedId },
      content: 'Ready?',
    });
    asks.append({
      conversationId,
      requestId: input.requestId,
      askOrigin: { sessionId: input.sessionId, messageId: input.requestId },
      content: 'Thanks',
      replyTo: { kind: 'message', id: quotedId },
    });
    const legacy = {
      type: 'user' as const,
      uuid: input.requestId,
      session_id: input.sessionId,
      parent_tool_use_id: null,
      message: { role: 'user' as const, content },
      inputKind: 'human' as const,
      humanContent: [{ type: 'text' as const, text: 'Thanks' }],
      replyTo: { kind: 'message' as const, id: quotedId },
    };
    expect(mailbox.sdkMessageRepo.saveSDKMessage(input.sessionId, legacy as never)).toBe(true);
    const retry = {
      ...input,
      content: 'Thanks',
      replyTo: { kind: 'message' as const, id: quotedId },
    };
    expect(await invoke(retry)).toMatchObject({ value: { ok: true, created: false } });
    const first = JSON.parse(mailbox.sdkRows()[0].sdk_message);
    expect(first.message.content).toEqual(content);
    expect(first.humanContent).toEqual(legacy.humanContent);
    expect(await invoke(retry)).toMatchObject({ value: { ok: true, created: false } });
    expect(JSON.parse(mailbox.sdkRows()[0].sdk_message)).toEqual(first);
    expect(mailbox.sdkRows()).toHaveLength(1);
  });
  test('a storage fault rolls back the prompt and never reports acceptance', async () => {
    mailbox.db.exec('DROP TABLE job_queue');
    expect(await invoke()).toMatchObject({ kind: 'failed', code: 'execution_failed' });
    expect(mailbox.sdkRows()).toEqual([]);
  });
});
