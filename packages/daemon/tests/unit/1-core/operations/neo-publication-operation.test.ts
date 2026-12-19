import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { vi } from 'vitest';
import { subscribeToStructuredLogs, type StructuredLogEvent } from '@hyperneo/shared';
import {
  createNeoPublicationOperation,
  publicationIdFor,
} from '../../../../src/lib/neo/publication-operation.ts';
import { createOperationMcpHandler } from '../../../../src/lib/operations/mcp-adapter.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { NeoFrontInputRepository } from '../../../../src/storage/repositories/neo-front-input-worker.ts';
import { NeoPublicationRepository } from '../../../../src/storage/repositories/neo-publication-repository.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { runMigration283 } from '../../../../src/storage/schema/m283-neo-work-origins.ts';
import { runMigration288 } from '../../../../src/storage/schema/m288-neo-publications.ts';
import { runMigration586 } from '../../../../src/storage/schema/m586-neo-publication-answer-indexes.ts';
import { runMigration289 } from '../../../../src/storage/schema/m289-neo-conversation-asks.ts';
import { runMigration387 } from '../../../../src/storage/schema/m387-neo-ask-todo-tables.ts';
import { runMigration496 } from '../../../../src/storage/schema/m496-neo-front-inputs.ts';
import { runMigration515 } from '../../../../src/storage/schema/m515-neo-question-held.ts';
import { createNeoTables } from '../../../../src/storage/schema/neo.ts';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db.ts';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishHandoff, publicHandoffReference } from '../../../../src/lib/handoffs/outbox.ts';
import { DELIVERABLE_CHAR_LIMIT } from '../../../../src/lib/neo/publication.ts';
import { NEO_REPLY_CHAR_LIMIT, neoCharCount } from '@hyperneo/shared/types/neo-publication';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import { frontSessionId } from '../../../../src/lib/neo/front-mode.ts';

const conversationId = '10000000-0000-4000-8000-000000000001';
const root = { sessionId: `neo:${conversationId}`, kind: 'neo' as const, projectId: null };
const draft = { requestId: 'send-one', text: 'Ready', details: 'The comparison is ready.' };
const report = {
  daemonId: '30000000-0000-4000-8000-000000000001',
  artifactId: 'comparison',
  title: 'Comparison',
  kind: 'html' as const,
  byteLength: 100,
};
const video = { ...report, artifactId: 'video', kind: 'video' as const };
const caller = { source: 'mcp' as const, sessionId: root.sessionId, role: 'neo' as const };

const question = { id: 'question', askId: 'ask' };

describe('Neo publication without runtime input attribution', () => {
  let mailbox: MailboxTestDb;
  let ledger: NeoPublicationRepository;
  let operation: ReturnType<typeof createNeoPublicationOperation>['operation'];
  let publish: ReturnType<typeof createNeoPublicationOperation>['publish'];
  let runtime: Parameters<typeof createNeoPublicationOperation>[0];
  const notify = vi.fn();
  let held: Promise<void> | null;
  let failWrite: boolean;
  let sourceSession: string | undefined;
  let received: Set<string>;
  let current: string[];
  let inputs: NeoFrontInputRepository;
  beforeEach(() => {
    mailbox = createMailboxTestDb();
    createNeoTables(mailbox.db);
    runMigration283(mailbox.db);
    runMigration288(mailbox.db);
    runMigration586(mailbox.db);
    runMigration289(mailbox.db);
    runMigration387(mailbox.db);
    runMigration496(mailbox.db);
    runMigration515(mailbox.db);
    mailbox.db.exec('ALTER TABLE neo_questions RENAME COLUMN ask_id TO matter_id');
    mailbox.db.exec('ALTER TABLE neo_questions ADD COLUMN session_id TEXT');
    mailbox.db.exec('ALTER TABLE neo_asks RENAME TO neo_matters');
    const repo = new NeoRepository(mailbox.db);
    mailbox.db.prepare('INSERT INTO sessions(id) VALUES (?)').run(root.sessionId);
    repo.reserveBinding(root);
    repo.saveProject({ id: 'garden', title: 'Garden', summary: '', context: '' }, 0);
    ledger = new NeoPublicationRepository(mailbox.db);
    inputs = new NeoFrontInputRepository(mailbox.db);
    notify.mockClear();
    held = null;
    failWrite = false;
    sourceSession = undefined;
    received = new Set();
    current = [];
    runtime = {
      ...{ currentHumanInputs: () => current },
      receivedHumanInputs: (_sessionId, ids) => ids.every((id) => received.has(id)),
      getBinding: (id) => repo.getBindingBySession(id),
      getRootBinding: () => repo.defaultBinding(),
      hasProject: (id) => !!repo.getProject(id),
      publication: (conversation, id) => ledger.get(conversation, id),
      lookupSession: (id: string) =>
        id === 'worker' || id === root.sessionId ? 'found' : 'not_found',
      sourceSession: () => sourceSession,
      append: async (input, _speaker, cardQuestionId) => {
        if (held) await held;
        if (failWrite) throw new Error('writer failed');
        return ledger.append(input, undefined, { cardQuestionId });
      },
      speech: async () => ({ listening: 'no', spokenDelivered: false }),
      notify,
      artifact: (id, who) =>
        who.sessionId === root.sessionId
          ? ([report, video].find((ref) => ref.artifactId === id) ?? null)
          : null,
    };
    ({ publish, operation } = createNeoPublicationOperation(runtime));
  });
  afterEach(() => mailbox.close());
  const rawPayload = () =>
    (
      mailbox.db.prepare('SELECT payload_json FROM neo_publications').get() as {
        payload_json: string;
      }
    ).payload_json;

  test('refuses unavailable cards without taking the request ID', async () => {
    const input = { ...draft, card: { questionId: question.id } };
    expect(await publish(input, caller)).toEqual({ accepted: false, reason: 'unknown_card' });
    mailbox.db
      .prepare(
        "INSERT INTO neo_matters(id, session_id, title, request, status, created_at, updated_at) VALUES (?, ?, 'Proceed', '', 'open', 1, 1)"
      )
      .run(question.askId, root.sessionId);
    mailbox.db
      .prepare(
        "INSERT INTO neo_questions(id, matter_id, text, kind, start_todos, created_at) VALUES (?, ?, 'Proceed?', 'yesno', '[]', 1)"
      )
      .run(question.id, question.askId);
    const setState = mailbox.db.prepare(
      'UPDATE neo_questions SET state = ?, held_at = ? WHERE id = ?'
    );
    for (const [state, heldAt, reason] of [
      ['open', 1, 'held'],
      ['answered', null, 'answered'],
      ['retired', null, 'retired'],
    ] as const) {
      setState.run(state, heldAt, question.id);
      expect(await publish(input, caller)).toEqual({
        accepted: false,
        reason: 'card_not_open',
        detail: expect.stringContaining('is ' + reason),
      });
    }
    expect(ledger.list(conversationId)).toEqual([]);
    setState.run('open', null, question.id);
    const first = await publish(input, caller);
    expect(first).toMatchObject({
      accepted: true,
      created: true,
      publication: { card: { askId: question.askId, questionId: question.id } },
    });
    setState.run('answered', null, question.id);
    expect(await publish(input, caller)).toMatchObject({ ...first, created: false });
    expect(await publish({ ...input, card: { questionId: 'different' } }, caller)).toEqual({
      accepted: false,
      reason: 'publication_conflict',
    });
  });

  test('refuses a card the human replied to after it was written', async () => {
    mailbox.db
      .prepare(
        "INSERT INTO neo_matters(id, session_id, title, request, status, created_at, updated_at) VALUES (?, ?, 'Design', '', 'open', 1, 1)"
      )
      .run(question.askId, root.sessionId);
    mailbox.db
      .prepare(
        "INSERT INTO neo_questions(id, matter_id, text, kind, options, start_todos, created_at) VALUES (?, ?, 'Sign the design: notice at 60%', 'choice', '[\"Sign\"]', '[]', ?)"
      )
      .run(question.id, question.askId, Date.parse('2026-01-01T10:00:00.000Z'));
    const input = { ...draft, card: { questionId: question.id } };
    const humanReply = (requestId: string, at: string, replyTo: object) =>
      mailbox.db
        .prepare(
          'INSERT INTO neo_conversation_asks(conversation_id, request_id, payload_json, created_at) VALUES (?, ?, ?, ?)'
        )
        .run(
          conversationId,
          requestId,
          JSON.stringify({
            conversationId,
            requestId,
            content: [{ type: 'text', text: 'Use 70% instead' }],
            replyTo,
          }),
          at
        );
    humanReply('10000000-0000-4000-8000-0000000000a1', '2026-01-01T10:05:00.000Z', {
      kind: 'message',
      id: 'other',
    });
    humanReply('10000000-0000-4000-8000-0000000000a2', '2026-01-01T09:00:00.000Z', {
      kind: 'question',
      id: question.id,
    });
    humanReply('10000000-0000-4000-8000-0000000000a3', '2026-01-01T10:10:00.000Z', {
      kind: 'question',
      id: 'another-card',
    });
    expect(await publish({ ...input, requestId: 'before-reply' }, caller)).toMatchObject({
      accepted: true,
      publication: { card: { questionId: question.id } },
    });
    humanReply('10000000-0000-4000-8000-0000000000a4', '2026-01-01T10:15:00.000Z', {
      kind: 'question',
      id: question.id,
    });
    expect(await publish({ ...input, requestId: 'after-reply' }, caller)).toEqual({
      accepted: false,
      reason: 'card_stale',
      detail: expect.stringMatching(/replaces: question.+drop card/),
    });
    expect(ledger.get(conversationId, publicationIdFor(root.sessionId, 'after-reply'))).toBeNull();
  });

  test('refuses a card on a front publication even when front is the speaker', async () => {
    const sessionId = frontSessionId(conversationId);
    runtime.getBinding = () => ({ ...root, sessionId });
    runtime.isPublicationSpeaker = (id) => id === sessionId;
    expect(
      await publish({ ...draft, card: { questionId: question.id } }, { ...caller, sessionId })
    ).toEqual({ accepted: false, reason: 'invalid_publication' });
  });

  test('presents successful operation receipts without changing internal publication', async () => {
    const present = vi.fn(async (items: NeoPublication[]) =>
      items.map((item) => ({ ...item, shortText: 'Presented' }))
    );
    const { publish: internal, operation: publicOperation } = createNeoPublicationOperation(
      runtime,
      present
    );
    const internalReceipt = await internal({ ...draft, requestId: 'internal' }, caller);
    expect(internalReceipt).toMatchObject({ accepted: true, publication: { shortText: 'Ready' } });
    expect(present).not.toHaveBeenCalled();

    const handler = createOperationMcpHandler(
      createOperationRegistry([publicOperation]),
      () => caller
    );
    const response = await handler({ name: 'neo.publication.publish', input: draft });
    expect(JSON.parse(response.content[0].text)).toMatchObject({
      accepted: true,
      publication: { shortText: 'Presented' },
    });
    expect(present).toHaveBeenCalledTimes(1);
    expect(ledger.list(conversationId)?.map((entry) => entry.shortText)).toEqual([
      'Ready',
      'Ready',
    ]);

    const rejected = await handler({
      name: 'neo.publication.publish',
      input: {
        ...draft,
        requestId: 'rejected',
        replyTo: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      },
    });
    expect(JSON.parse(rejected.content[0].text)).toMatchObject({
      accepted: false,
      reason: expect.stringContaining('unknown_reply_target'),
    });
    expect(present).toHaveBeenCalledTimes(1);
  });

  test('propagates publication presentation failures from the operation', async () => {
    const { operation: publicOperation } = createNeoPublicationOperation(runtime, async () => {
      throw new Error('presentation failed');
    });
    await expect(publicOperation.execute(draft as never, caller)).rejects.toThrow(
      'presentation failed'
    );
  });

  test('retains verified worker handoffs and refuses forged, foreign or altered ones without writing', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'publication-handoff-')));
    const prior = process.env.HYPERNEO_DATA_DIR;
    process.env.HYPERNEO_DATA_DIR = dir;
    process.env.HYPERNEO_WORKER_ROOT = dir;
    try {
      const drafts = join(dir, 'handoffs', 'worker', 'drafts');
      mkdirSync(drafts, { recursive: true });
      writeFileSync(join(drafts, 'report.md'), '# Synthetic report\n');
      const snapshot = await publishHandoff(dir, 'worker', 'report.md');
      if (snapshot.kind !== 'published') throw new Error('publish failed');
      const reference = publicHandoffReference(snapshot.reference);
      for (const invalid of [
        { ...reference, daemonId: '00000000-0000-4000-8000-000000000000' },
        { ...reference, name: 'other.md' },
        { ...reference, byteLength: reference.byteLength + 1 },
        { ...reference, sha256: '0'.repeat(64) },
      ]) {
        const rejected = await publish({ ...draft, artifacts: [report, invalid] }, caller);
        expect(rejected).toMatchObject({ accepted: false, reason: 'invalid_artifact_reference' });
        expect(ledger.list(conversationId)).toHaveLength(0);
      }
      const withPath = await publish(
        { ...draft, artifacts: [{ ...reference, path: snapshot.reference.path }] },
        caller
      );
      expect(withPath).toMatchObject({ accepted: false });
      expect(ledger.list(conversationId)).toHaveLength(0);
      const accepted = await publish({ ...draft, artifacts: [report, reference] }, caller);
      expect(accepted).toMatchObject({
        accepted: true,
        publication: { artifacts: [report, reference] },
      });
      expect(rawPayload()).not.toContain(dir);
      expect(await publish({ ...draft, artifacts: [report, reference] }, caller)).toMatchObject({
        accepted: true,
        created: false,
      });
      chmodSync(snapshot.reference.path, 0o600);
      writeFileSync(snapshot.reference.path, 'tampered');
      expect(
        await publish({ ...draft, requestId: 'tampered', artifacts: [reference] }, caller)
      ).toMatchObject({ accepted: false, reason: 'invalid_artifact_reference' });
      expect(ledger.list(conversationId)).toHaveLength(1);
    } finally {
      if (prior === undefined) delete process.env.HYPERNEO_DATA_DIR;
      else process.env.HYPERNEO_DATA_DIR = prior;
      delete process.env.HYPERNEO_WORKER_ROOT;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('published and retried messages tell the model no assistant text is needed unless a record was requested', async () => {
    const handler = createOperationMcpHandler(createOperationRegistry([operation]), () => caller);
    const send = (input = draft) => handler({ name: 'neo.publication.publish', input });
    const first = JSON.parse((await send()).content[0].text);
    expect(first).toMatchObject({
      accepted: true,
      created: true,
      guidance:
        'Already shown to the user; no assistant text this turn except a requested transcript/record or required scheduled-wake summary.',
    });
    const retry = JSON.parse((await send()).content[0].text);
    expect(retry).toMatchObject({ accepted: true, created: false, guidance: first.guidance });
    expect(ledger.list(conversationId)).toHaveLength(1);
    const conflict = JSON.parse(
      (await send({ ...draft, details: 'A different message.' })).content[0].text
    );
    expect(conflict.accepted).toBe(false);
    expect(conflict.guidance).toBeUndefined();
  });

  test('timestamps publication after the durable write without logging its text', async () => {
    const logs: StructuredLogEvent[] = [];
    const unsubscribe = subscribeToStructuredLogs((event) => {
      if (event.message === 'voice.publication.persisted') logs.push(event);
    });
    let release = () => {};
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const pending = publish(draft, caller);
      await Promise.resolve();
      expect(logs).toHaveLength(0);
      release();
      const receipt = await pending;
      expect(receipt.accepted).toBe(true);
      await publish(draft, caller);
      expect(logs).toHaveLength(1);
      expect(logs[0].metadata).toMatchObject({
        sessionId: root.sessionId,
        requestId: draft.requestId,
        atMs: expect.any(Number),
      });
      expect(JSON.stringify(logs)).not.toContain(draft.details);
    } finally {
      release();
      unsubscribe();
    }
  });

  test('publication notifications wait for the durable write receipt', async () => {
    let release = () => {};
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = publish(draft, caller);
    await Promise.resolve();
    expect(notify).not.toHaveBeenCalled();
    expect(ledger.list(conversationId)).toHaveLength(0);
    release();
    expect(await pending).toMatchObject({ accepted: true, created: true });
    expect(notify).toHaveBeenCalledOnce();
    expect(ledger.list(conversationId)).toHaveLength(1);
  });

  test('a failed writer does not announce an unpersisted publication', async () => {
    failWrite = true;
    await expect(publish(draft, caller)).rejects.toThrow('writer failed');
    expect(notify).not.toHaveBeenCalled();
    expect(ledger.list(conversationId)).toHaveLength(0);
  });

  test('publishes without a holder and leaves answered input unspecified', async () => {
    const receipt = await publish(draft, caller);
    expect(receipt).toMatchObject({ accepted: true, created: true });
    expect(receipt).not.toHaveProperty('answered');
    expect(ledger.list(conversationId)).toEqual([expect.objectContaining({ shortText: 'Ready' })]);
    const stored = ledger.list(conversationId)![0];
    expect(stored.askOrigin).toBeUndefined();
    expect(stored.producerInput).toBeUndefined();
    expect(notify).toHaveBeenCalledOnce();
  });

  test('retries the same request without duplicating or rewriting the publication', async () => {
    expect(await publish(draft, caller)).toMatchObject({ accepted: true, created: true });
    expect(await publish(draft, caller)).toMatchObject({ accepted: true, created: false });
    expect(await publish({ ...draft, text: 'Changed' }, caller)).toMatchObject({
      accepted: false,
      reason: 'publication_conflict',
    });
    expect(ledger.list(conversationId)).toHaveLength(1);
    expect(await publish({ ...draft, requestId: 'send-two' }, caller)).toMatchObject({
      accepted: true,
      created: true,
    });
  });

  test.each(['worker', 'ordinary', 'neo:foreign'])(
    'refuses a foreign publisher %s',
    async (sessionId) => {
      expect(await publish(draft, { ...caller, sessionId })).toMatchObject({
        accepted: false,
        reason: 'avatar_required',
      });
      expect(ledger.list(conversationId)).toHaveLength(0);
    }
  );

  test('refuses a Neo clone acting as the Neo session', async () => {
    const clone = { ...caller, cloneSessionId: 'neo:clone:one' };
    expect(await publish(draft, clone)).toMatchObject({
      accepted: false,
      reason: 'avatar_required',
    });
    expect(ledger.list(conversationId)).toHaveLength(0);
  });

  test('refuses a human transport even with the Neo session id', async () => {
    expect(await publish(draft, { ...caller, source: 'rpc' })).toMatchObject({ accepted: false });
  });

  test.each([
    { ...report, artifactId: 'missing' },
    { ...report, byteLength: report.byteLength + 1 },
    { ...report, daemonId: '40000000-0000-4000-8000-000000000001' },
  ])(
    'rejects an unavailable or mismatched artifact without publishing and allows a corrected retry',
    async (invalid) => {
      expect(await publish({ ...draft, artifacts: [report, invalid] }, caller)).toMatchObject({
        accepted: false,
        reason: 'invalid_artifact_reference',
      });
      expect(ledger.list(conversationId)).toHaveLength(0);
      expect(notify).not.toHaveBeenCalled();
      expect(await publish({ ...draft, artifacts: [report] }, caller)).toMatchObject({
        accepted: true,
        created: true,
        publication: { artifacts: [report] },
      });
    }
  );

  test('withholds registered video without poisoning an existing publication page', async () => {
    expect(await publish({ ...draft, artifacts: [report] }, caller)).toMatchObject({
      accepted: true,
    });
    const before = ledger.list(conversationId);
    notify.mockClear();
    expect(
      await publish({ ...draft, requestId: 'video', artifacts: [video] }, caller)
    ).toMatchObject({
      accepted: false,
      reason: 'invalid_artifact_reference',
    });
    expect(ledger.list(conversationId)).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
  });

  test.each(['work', 'consultation'])('rejects %s links at the publish input schema', (kind) => {
    expect(
      operation.inputSchema.safeParse({ ...draft, links: [{ kind, id: 'old', label: 'Old' }] })
        .success
    ).toBe(false);
  });

  test('rejects an unknown project without saving and accepts a corrected retry', async () => {
    expect(
      await publish(
        { ...draft, links: [{ kind: 'project', id: 'missing', label: 'Missing' }] },
        caller
      )
    ).toEqual({
      accepted: false,
      reason: 'unknown_project',
      detail: 'Unknown project link: missing (Missing)',
    });
    expect(ledger.list(conversationId)).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
    const links = [{ kind: 'project' as const, id: 'garden', label: 'Garden' }];
    expect(await publish({ ...draft, links }, caller)).toMatchObject({
      accepted: true,
      created: true,
      publication: { links },
    });
    expect(ledger.list(conversationId)).toEqual([expect.objectContaining({ links })]);
  });

  test('session null is rejected as an invalid publication', async () => {
    const handler = createOperationMcpHandler(createOperationRegistry([operation]), () => caller);
    const reply = JSON.parse(
      (await handler({ name: 'neo.publication.publish', input: { ...draft, session: null } }))
        .content[0].text
    );
    expect(reply.accepted).toBe(false);
    expect(reply.reason).toStartWith('invalid_publication');
    expect(ledger.list(conversationId)).toHaveLength(0);
  });

  test('Open never points at Neo: its own session is rejected, a worker is kept', async () => {
    const own = await publish({ ...draft, session: root.sessionId }, caller);
    expect(own).toEqual({
      accepted: false,
      reason: 'unknown_session',
      detail: `Unknown session: ${root.sessionId}`,
    });
    expect(ledger.list(conversationId)).toHaveLength(0);

    sourceSession = root.sessionId;
    await publish({ ...draft, requestId: 'send-two' }, caller);
    expect(ledger.list(conversationId)[0].session).toBeUndefined();

    await publish({ ...draft, requestId: 'send-three', session: 'worker' }, caller);
    expect(ledger.list(conversationId)[1].session).toBe('worker');
  });

  test('a stored Neo session is hidden from readers and left in the row', async () => {
    await publish({ ...draft, session: 'worker' }, caller);
    const stored = JSON.stringify({ ...JSON.parse(rawPayload()), session: root.sessionId });
    mailbox.db.prepare('UPDATE neo_publications SET payload_json = ?').run(stored);

    expect(ledger.list(conversationId)[0].session).toBeUndefined();
    expect(JSON.parse(rawPayload()).session).toBe(root.sessionId);
  });

  test('a retry of a row that stored a Neo session is the same send', async () => {
    await publish(draft, caller);
    const stored = JSON.stringify({ ...JSON.parse(rawPayload()), session: root.sessionId });
    mailbox.db.prepare('UPDATE neo_publications SET payload_json = ?').run(stored);

    expect(await publish(draft, caller)).toMatchObject({ accepted: true, created: false });
    expect(ledger.list(conversationId)).toHaveLength(1);
    expect(rawPayload()).toBe(stored);
  });

  test('rejects an unknown session without saving and accepts a corrected retry', async () => {
    expect(await publish({ ...draft, session: 'missing' }, caller)).toEqual({
      accepted: false,
      reason: 'unknown_session',
      detail: 'Unknown session: missing',
    });
    expect(ledger.list(conversationId)).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
    expect(await publish({ ...draft, session: 'worker' }, caller)).toMatchObject({
      accepted: true,
      created: true,
      publication: { session: 'worker' },
    });
    expect(ledger.list(conversationId)[0]).toMatchObject({ session: 'worker' });
  });

  test('fills a certain source session and leaves an uncertain source empty', async () => {
    sourceSession = 'worker';
    expect(await publish(draft, caller)).toMatchObject({
      accepted: true,
      publication: { session: 'worker' },
    });
    sourceSession = undefined;
    const uncertain = await publish({ ...draft, requestId: 'uncertain' }, caller);
    expect(uncertain).toMatchObject({ accepted: true });
    expect(ledger.list(conversationId)[1].session).toBeUndefined();
    sourceSession = 'gone';
    expect(await publish({ ...draft, requestId: 'gone' }, caller)).toMatchObject({
      accepted: true,
    });
    expect(ledger.list(conversationId)[2].session).toBeUndefined();
  });

  test('pins an auto-filled session when the same request is retried after its turn ends', async () => {
    sourceSession = 'worker';
    expect(await publish(draft, caller)).toMatchObject({
      accepted: true,
      created: true,
      publication: { session: 'worker' },
    });
    sourceSession = undefined;
    expect(await publish(draft, caller)).toMatchObject({
      accepted: true,
      created: false,
      publication: { session: 'worker' },
    });
    expect(ledger.list(conversationId)).toHaveLength(1);
    expect(await publish({ ...draft, text: 'Changed' }, caller)).toMatchObject({
      accepted: false,
      reason: 'publication_conflict',
    });
  });

  test('keeps an originally empty session empty when retrying in a worker turn', async () => {
    expect(await publish(draft, caller)).toMatchObject({ accepted: true, created: true });
    sourceSession = 'worker';
    expect(await publish(draft, caller)).toMatchObject({ accepted: true, created: false });
    expect(ledger.list(conversationId)).toHaveLength(1);
    expect(ledger.list(conversationId)[0].session).toBeUndefined();
  });

  test('an omitted replyTo answers nothing even while human inputs wait', async () => {
    const pending = [
      '00000000-0000-4000-8000-000000000010',
      '00000000-0000-4000-8000-000000000011',
    ];
    for (const id of pending) inputs.accept(conversationId, id, true);
    received = new Set(pending);
    current = [...pending];
    const receipt = await publish(draft, caller);
    expect(receipt).toMatchObject({ accepted: true, created: true });
    expect(ledger.list(conversationId)![0].replyTo).toBeUndefined();
    for (const id of pending) expect(inputs.get(conversationId, id)?.owner).toBeNull();
  });

  test('an explicit replyTo answers exactly those inputs and no others', async () => {
    const answered = '00000000-0000-4000-8000-000000000010';
    const pending = '00000000-0000-4000-8000-000000000011';
    for (const id of [answered, pending]) inputs.accept(conversationId, id, true);
    received = new Set([answered, pending]);
    current = [answered, pending];
    const receipt = await publish({ ...draft, replyTo: [answered] }, caller);
    expect(receipt).toMatchObject({
      accepted: true,
      created: true,
      publication: { replyTo: [answered] },
    });
    expect(inputs.get(conversationId, answered)?.owner).toBe('neo');
    expect(inputs.get(conversationId, pending)?.owner).toBeNull();
  });

  test('a card reply claims its source message ids through cardReply alone', async () => {
    const source = '00000000-0000-4000-8000-000000000010';
    inputs.accept(conversationId, source, true);
    received = new Set([source]);
    mailbox.db
      .prepare(
        "INSERT INTO neo_questions(id,matter_id,text,kind,start_todos,created_at) VALUES ('question','ask','Review?','choice','[]',1)"
      )
      .run();
    const cardReply = {
      askId: 'ask',
      questionId: 'question',
      mutationId: '30000000-0000-4000-8000-000000000009',
      sourceMessageIds: [source],
    };
    const receipt = await publish({ ...draft, cardReply }, caller);
    expect(receipt).toMatchObject({ accepted: true, created: true });
    expect(ledger.list(conversationId)![0].cardReply).toEqual(cardReply);
    expect(inputs.get(conversationId, source)?.owner).toBe('neo');
  });

  test('a replyTo naming an unknown id rejects the whole publication', async () => {
    const unknown = '00000000-0000-4000-8000-0000000000ff';
    const receipt = await publish({ ...draft, replyTo: [unknown] }, caller);
    expect(receipt).toMatchObject({ accepted: false, reason: 'unknown_reply_target' });
    expect(ledger.list(conversationId)).toHaveLength(0);
  });

  test('a replyTo mixing one valid and one unknown id appends and claims nothing', async () => {
    const answered = '00000000-0000-4000-8000-000000000010';
    const unknown = '00000000-0000-4000-8000-0000000000ff';
    inputs.accept(conversationId, answered, true);
    inputs.accept(conversationId, unknown, true);
    received = new Set([answered]);
    const receipt = await publish({ ...draft, replyTo: [answered, unknown] }, caller);
    expect(receipt).toMatchObject({ accepted: false, reason: 'unknown_reply_target' });
    expect(ledger.list(conversationId)).toHaveLength(0);
    expect(inputs.get(conversationId, answered)?.owner).toBeNull();
  });

  test('publishes a text-only reply from one text field and stores it verbatim', async () => {
    const content = '> quoted line\n\n```ts\nconst draft = "as written";\n```';
    const receipt = await publish({ requestId: 'send-verbatim', text: content }, caller);
    expect(receipt).toMatchObject({
      accepted: true,
      created: true,
      publication: { verbatim: true, fullText: content },
    });
    const stored = ledger.list(conversationId)![0];
    expect(stored).not.toHaveProperty('shortText');
    expect(stored).toMatchObject({ verbatim: true });
    expect(stored.fullText).toBe(content);
  });

  test('publishes longer details as summary and details and folds shorter details in', async () => {
    const split = await publish(
      { requestId: 'send-split', text: 'The result', details: 'More supporting detail.' },
      caller
    );
    expect(split).toMatchObject({
      accepted: true,
      created: true,
      publication: { shortText: 'The result', fullText: 'More supporting detail.' },
    });
    const stored = ledger.list(conversationId)![0];
    expect(stored).toMatchObject({ shortText: 'The result', fullText: 'More supporting detail.' });
    expect(stored.verbatim).toBeUndefined();

    const folded = await publish(
      {
        requestId: 'send-folded',
        text: 'The full answer with everything the human needs.',
        details: 'a short addendum',
      },
      caller
    );
    expect(folded).toMatchObject({
      accepted: true,
      created: true,
      publication: {
        verbatim: true,
        fullText: 'The full answer with everything the human needs.\n\na short addendum',
      },
    });
    const foldedRow = ledger.list(conversationId)![1];
    expect(foldedRow).not.toHaveProperty('shortText');
    expect(foldedRow.verbatim).toBe(true);
    expect(foldedRow.fullText).toBe(
      'The full answer with everything the human needs.\n\na short addendum'
    );
  });

  test('holds every reply text to the character limit, with or without details', async () => {
    const send = (requestId: string, text: string, details?: string) =>
      publish({ requestId, text, ...(details === undefined ? {} : { details }) }, caller);
    const long = `${'The build is green and the review is finished. '.repeat(10)}The branch is ready to merge.`;
    expect(long.length).toBeGreaterThan(NEO_REPLY_CHAR_LIMIT);
    expect(await send('long-alone', long)).toMatchObject({
      accepted: false,
      reason: 'reply_needs_details',
    });
    expect(await send('long-with-details', long, `${long} ${long}`)).toMatchObject({
      accepted: false,
      reason: 'reply_summary_too_long',
    });
    expect(await send('long-short-details', long, 'One more note.')).toMatchObject({
      accepted: false,
      reason: 'reply_summary_too_long',
    });
    expect(ledger.list(conversationId) ?? []).toHaveLength(0);

    for (const [requestId, text] of [
      ['chars-at-limit', 'x'.repeat(NEO_REPLY_CHAR_LIMIT)],
      ['many-lines', 'Status\n- a\n- b\n- c\n- d\n- e\n- f\n- g\n- h'],
      ['blank-between', 'Merged.\n\n- CI green\n- Reviewed\n- Deployed\n- Docs updated'],
      ['five-lines', 'Title\n- a\n- b\n- c\n- d'],
      ['blank-inside-five', 'Merged.\n\n- CI green\n- Reviewed\n- Docs updated'],
      ['terminal-newline', 'Title\n- a\n- b\n- c\n- d\n'],
    ] as const)
      expect(await send(requestId, text)).toMatchObject({
        accepted: true,
        publication: { verbatim: true, fullText: text },
      });
    expect(await send('split', 'Merged and green.', long)).toMatchObject({
      accepted: true,
      publication: { shortText: 'Merged and green.', fullText: long },
    });
    expect(await send('fold', 'a'.repeat(NEO_REPLY_CHAR_LIMIT - 5), 'b'.repeat(3))).toMatchObject({
      accepted: true,
      publication: { verbatim: true, fullText: `${'a'.repeat(NEO_REPLY_CHAR_LIMIT - 5)}\n\nbbb` },
    });
    expect(
      await send('no-fold', 'a'.repeat(NEO_REPLY_CHAR_LIMIT - 5), 'b'.repeat(20))
    ).toMatchObject({
      accepted: true,
      publication: { shortText: 'a'.repeat(NEO_REPLY_CHAR_LIMIT - 5), fullText: 'b'.repeat(20) },
    });
    expect(ledger.list(conversationId)).toHaveLength(9);
  });

  test('refuses exactly one character over the reply limit', async () => {
    expect(
      await publish({ requestId: 'chars-over', text: 'x'.repeat(NEO_REPLY_CHAR_LIMIT + 1) }, caller)
    ).toMatchObject({ accepted: false, reason: 'reply_needs_details' });
    expect(ledger.list(conversationId) ?? []).toHaveLength(0);
  });

  test('counts an astral character once, not twice', async () => {
    const emoji = '😀'.repeat(NEO_REPLY_CHAR_LIMIT);
    expect(emoji.length).toBeGreaterThan(NEO_REPLY_CHAR_LIMIT);
    expect(neoCharCount(emoji)).toBe(NEO_REPLY_CHAR_LIMIT);
    expect(await publish({ requestId: 'emoji-at-limit', text: emoji }, caller)).toMatchObject({
      accepted: true,
      publication: { verbatim: true, fullText: emoji },
    });
    const over = '😀'.repeat(NEO_REPLY_CHAR_LIMIT + 1);
    expect(await publish({ requestId: 'emoji-over', text: over }, caller)).toMatchObject({
      accepted: false,
      reason: 'reply_needs_details',
    });
    expect(ledger.list(conversationId)).toHaveLength(1);
  });

  test('accepts a deliverable at its ceiling and refuses one character more', async () => {
    const atCeiling = 'x'.repeat(DELIVERABLE_CHAR_LIMIT);
    expect(
      await publish(
        { requestId: 'deliverable-at-ceiling', text: atCeiling, deliverable: true },
        caller
      )
    ).toMatchObject({
      accepted: true,
      publication: { verbatim: true, deliverable: true, fullText: atCeiling },
    });
    expect(
      await publish(
        {
          requestId: 'deliverable-over',
          text: 'x'.repeat(DELIVERABLE_CHAR_LIMIT + 1),
          deliverable: true,
        },
        caller
      )
    ).toMatchObject({ accepted: false, reason: 'invalid_publication' });
    expect(ledger.list(conversationId)).toHaveLength(1);
  });

  test('exempts a deliverable from the limit and refuses details beside it', async () => {
    const letter = `Dear Sam,\n\n${'The handover notes run through the whole week. '.repeat(12)}\n\nThanks,\nMarc`;
    expect(letter.length).toBeGreaterThan(500);
    expect(await publish({ requestId: 'letter', text: letter }, caller)).toMatchObject({
      accepted: false,
      reason: 'reply_needs_details',
    });
    expect(
      await publish({ requestId: 'letter', text: letter, deliverable: true }, caller)
    ).toMatchObject({
      accepted: true,
      publication: { verbatim: true, fullText: letter },
    });
    expect(
      await publish(
        { requestId: 'letter-notes', text: letter, details: 'Sign as Marc.', deliverable: true },
        caller
      )
    ).toMatchObject({ accepted: false, reason: 'deliverable_with_details' });
    const cardReply = {
      askId: 'ask',
      questionId: 'question',
      mutationId: '30000000-0000-4000-8000-000000000011',
      sourceMessageIds: [conversationId],
    };
    for (const [requestId, text] of [
      ['letter-card', letter],
      ['letter-card-4001', 'x'.repeat(4001)],
      ['letter-card-ceiling', 'x'.repeat(DELIVERABLE_CHAR_LIMIT)],
    ] as const)
      expect(
        await publish({ requestId, text, deliverable: true, cardReply }, caller)
      ).toMatchObject({ accepted: false, reason: 'deliverable_card_reply' });
    expect(ledger.list(conversationId)).toHaveLength(1);
  });

  test('stores a deliverable past the reply field cap, up to its own ceiling', async () => {
    const translation = Array.from(
      { length: 600 },
      (_, index) => `Line ${index + 1}: the whole paragraph is copied here as written.`
    ).join('\n');
    expect(translation.length).toBeGreaterThan(16000);
    expect(await publish({ requestId: 'plain-long', text: translation }, caller)).toMatchObject({
      accepted: false,
      reason: 'reply_needs_details',
    });
    expect(
      await publish({ requestId: 'plain-huge', text: 'x'.repeat(64001) }, caller)
    ).toMatchObject({ accepted: false, reason: 'invalid_publication' });
    const deliverable = await publish(
      { requestId: 'deliverable-long', text: translation, deliverable: true },
      caller
    );
    expect(deliverable).toMatchObject({
      accepted: true,
      publication: { verbatim: true, deliverable: true, fullText: translation },
    });
    expect(ledger.list(conversationId)![0]).toMatchObject({
      deliverable: true,
      fullText: translation,
    });
  });

  test('classifies an over-long summary before the stored cap, and stores long details', async () => {
    const over = await publish(
      { requestId: 'send-long-summary', text: 'x'.repeat(16000), details: 'd'.repeat(15000) },
      caller
    );
    expect(over).toMatchObject({ accepted: false, reason: 'reply_summary_too_long' });
    expect(ledger.list(conversationId) ?? []).toHaveLength(0);
    expect(
      await publish(
        { requestId: 'send-long-details', text: 'Merged.', details: 'd'.repeat(15000) },
        caller
      )
    ).toMatchObject({ accepted: true, publication: { shortText: 'Merged.' } });
  });

  test('refuses the old shortText, fullText and verbatim fields', async () => {
    for (const old of [
      { requestId: 'old', shortText: 'Preview', fullText: 'Whole.' },
      { requestId: 'old', verbatim: true, fullText: 'Whole.' },
      { requestId: 'old', shortText: 'Preview', verbatim: true, fullText: 'Whole.' },
    ])
      expect(await publish(old, caller)).toMatchObject({
        accepted: false,
        reason: 'invalid_publication',
      });
    expect(ledger.list(conversationId)).toHaveLength(0);
  });

  test.each(['askOrigin', 'producerInput', 'conversationId', 'publicationId'])(
    'does not accept model authored runtime field %s',
    async (field) => {
      expect(await publish({ ...draft, [field]: 'forged' }, caller)).toMatchObject({
        accepted: false,
        reason: 'invalid_publication',
      });
    }
  );
});
