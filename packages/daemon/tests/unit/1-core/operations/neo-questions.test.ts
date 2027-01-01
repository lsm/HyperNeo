import { InProcessTransport, MessageHub, subscribeToStructuredLogs } from '@hyperneo/shared';
import { setupOperationHandlers } from '../../../../src/lib/rpc-handlers/operation-handlers.ts';
import { NEO_ANSWER_JOB } from '../../../../src/storage/repositories/neo-question-answer-repository.ts';
import type { NeoAnswerJob } from '../../../../src/lib/neo/question-operations.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { describe, expect, test } from 'bun:test';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import {
  createNeoQuestionOperations,
  neoQuestionAnsweredNote,
  planNeoQuestionAnswer,
} from '../../../../src/lib/neo/question-operations.ts';
import { addNeoTodo, NeoTodoDraftSchema } from '../../../../src/lib/neo/todo-operations.ts';
import { neoTodoWaitReason } from '../../../../src/lib/neo/todo-start-gate.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import type { ArtifactRefReader } from '../../../../src/lib/artifacts/read-operations.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishHandoff, publicHandoffReference } from '../../../../src/lib/handoffs/outbox.ts';
import { proposalQuestionId } from '../../../../src/lib/neo/proposal.ts';

const owner: OperationCaller = { source: 'mcp', sessionId: 'neo-a', role: 'neo' };
const human: OperationCaller = { source: 'rpc', principal: 'local' };

type Receipt = { ok: true; question: NeoQuestion } | { ok: false; reason: string };

function setup(
  artifact?: ArtifactRefReader,
  readSource?: Parameters<typeof createNeoQuestionOperations>[4],
  receivedHumanInputs?: Parameters<typeof createNeoQuestionOperations>[2]
) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo-a',
    originMessageId: 'm1',
    title: 'iOS card',
    request: 'Redo the iOS card',
    createdAt: 1,
  });
  const draft = { doneWhen: 'Merged', check: null, instruction: 'Do it', named: null };
  const fix = store.addTodo('t1', 'ask', { ...draft, title: 'List steps' }, 1);
  const rows = store.addTodo('t2', 'ask', { ...draft, title: 'Todo rows' }, 1);
  const told: string[] = [];
  let run!: NeoAnswerJob;
  const deliver = async () => {
    for (const job of new JobQueueRepository(db).dequeue(NEO_ANSWER_JOB, 10))
      await run(job, async (_owner, _question, note) => {
        told.push(note);
      });
  };
  const ops = Object.fromEntries(
    createNeoQuestionOperations(
      store,
      (handler) => {
        run = handler;
      },
      receivedHumanInputs,
      artifact,
      readSource ??
        (async (ref) =>
          ref.id === 'missing'
            ? null
            : {
                ...ref,
                name: 'Review worker',
                label: 'Codex · Review worker',
                provider: 'Codex',
                link: `codex://threads/${ref.id}`,
              })
    ).map((op) => [op.name, op])
  );
  const call = async (name: string, input: unknown, caller = owner) =>
    (await ops[name].execute(
      ops[name].inputSchema.parse(
        name === 'neo.question.ask' ? { retireWhen: pendingTodoCheck, ...(input as object) } : input
      ),
      caller
    )) as Receipt;
  const asked = async (input: Record<string, unknown>) => {
    const receipt = await call('neo.question.ask', { askId: 'ask', ...input });
    if (!receipt.ok) throw new Error(receipt.reason);
    if (receipt.question.askId === undefined) throw new Error('Expected an attached question');
    return receipt.question;
  };
  const seeded = (text: string, todoId?: string) =>
    store.askQuestion(
      crypto.randomUUID(),
      'ask',
      {
        text,
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        ...(todoId ? { todoId } : {}),
      },
      1
    );
  return { deliver, db, store, ops, call, asked, seeded, told, fix, rows };
}

test('logs one content-free timing per answer reply including refusals and RPC errors', async () => {
  const h = setup();
  const client = new MessageHub();
  const server = new MessageHub();
  const pair = InProcessTransport.createPair();
  client.registerTransport(pair[0]);
  server.registerTransport(pair[1]);
  setupOperationHandlers(server, createOperationRegistry(Object.values(h.ops)), () => null);
  const timings: unknown[] = [];
  const off = subscribeToStructuredLogs((event) => {
    if (event.message === 'neo.question.answer.reply') timings.push(event.metadata);
  });
  try {
    await Promise.all(pair.map((transport) => transport.initialize()));
    const questionId = h.seeded('Private question').id;
    const answer = (input: unknown) =>
      client.request('operation.invoke', { name: 'neo.question.answer', input });
    const input = { questionId, answer: 'Private answer' };
    expect(await answer(input)).toMatchObject({ ok: true });
    expect(await answer(input)).toMatchObject({ ok: false });
    await expect(answer({})).rejects.toThrow();
    await client.request('operation.invoke', { name: 'neo.question.get', input: { questionId } });
    const duration = expect.any(Number);
    const common = {
      argTypes: ['string'],
      elapsedMs: duration,
      waitMs: duration,
      lookupMs: duration,
      writeMs: duration,
      otherMs: duration,
      sendMs: duration,
      maxLagMs: duration,
    };
    expect(timings).toEqual([
      { ...common, cardKind: 'reply', outcome: 'accepted' },
      { ...common, cardKind: 'reply', outcome: 'rejected' },
      { ...common, cardKind: 'unknown', outcome: 'error', lookupMs: 0, writeMs: 0 },
    ]);
    for (const row of timings as Record<string, number>[]) {
      const stages = [row.waitMs, row.lookupMs, row.writeMs, row.otherMs, row.sendMs];
      expect(Math.min(...stages, row.maxLagMs)).toBeGreaterThanOrEqual(0);
      expect(Math.abs(stages.reduce((sum, ms) => sum + ms, 0) - row.elapsedMs)).toBeLessThan(0.031);
    }
    expect(timings[1]).toMatchObject({ writeMs: 0 });
  } finally {
    off();
    client.cleanup();
    server.cleanup();
    await Promise.all(pair.map((transport) => transport.close()));
    h.db.close();
  }
});

describe('neo.question operations', () => {
  test('an approval expires at ten minutes even before the next window check', () => {
    const { db, store, seeded } = setup();
    try {
      const ordinary = seeded('Keep this question open');
      const draft = {
        text: 'Send this message?',
        kind: 'choice' as const,
        options: ['Approve', "Don't approve"],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        action: {
          kind: 'send' as const,
          app: 'example',
          summary: 'Send',
          call: { tool: 'press_key', args: {} },
        },
      };
      const early = store.askQuestion('early', 'ask', draft, 1000);
      const late = store.askQuestion('late', 'ask', draft, 1000);
      expect(store.answerQuestion(early, ['Approve'], 'button', 600999)?.state).toBe('answered');
      expect(store.openActionCards().map((card) => card.id)).toEqual(['late']);
      expect(store.answerQuestion(late, ['Approve'], 'button', 601000)).toBeNull();
      expect(store.getQuestion('late')).toMatchObject({
        state: 'retired',
        answer: null,
        retiredReason: 'approval expired after 10 minutes, the worker will ask again',
      });
      const changed = store.askQuestion('changed', 'ask', draft, 1000);
      expect(store.retireActionCard(changed, 600999)?.retiredReason).toBe(
        'page changed, the worker will ask again'
      );
      expect(store.getQuestion(ordinary.id)?.state).toBe('open');
    } finally {
      db.close();
    }
  });

  test('only the owning Neo can retire or record a reply to a standalone card', async () => {
    const h = setup();
    try {
      const questionId = 'standalone';
      const sessionId = 'neo:standalone-owner';
      h.db
        .prepare(`INSERT INTO neo_questions (id, session_id, text, kind, created_at)
        VALUES (?, ?, 'Still needed?', 'reply', 1)`)
        .run(questionId, sessionId);
      const registry = createOperationRegistry(Object.values(h.ops));
      const owningNeo = { ...owner, sessionId };
      const retire = (caller: OperationCaller) =>
        invokeOperation(
          registry,
          'neo.question.retire',
          { questionId, reason: 'Superseded' },
          caller
        );
      const record = (caller: OperationCaller) =>
        invokeOperation(
          registry,
          'neo.question.recordReply',
          { questionId, messageId: crypto.randomUUID(), answer: 'No' },
          caller
        );
      const hold = (held: boolean) =>
        invokeOperation(
          registry,
          'neo.question.hold',
          { questionId, held, requestId: crypto.randomUUID() },
          human
        );
      const refused = (reason: RegExp) => ({
        kind: 'completed',
        value: { ok: false, reason: expect.stringMatching(reason) },
      });
      expect(await retire(owner)).toMatchObject(refused(/^other_session:/));
      expect(await record(owner)).toMatchObject(refused(/^other_session:/));
      expect(await hold(true)).toMatchObject({
        kind: 'completed',
        value: { ok: true, question: { id: questionId, sessionId, heldAt: expect.any(Number) } },
      });
      expect(await retire(owningNeo)).toMatchObject(refused(/^question_held:/));
      expect(await record(owningNeo)).toMatchObject(refused(/^question_held:/));
      expect(await hold(false)).toMatchObject({ kind: 'completed', value: { ok: true } });
      const retired = await retire(owningNeo);
      expect(retired).toMatchObject({
        kind: 'completed',
        value: { ok: true, question: { id: questionId, state: 'retired', sessionId } },
      });
      expect(retired).not.toHaveProperty('value.question.askId');
    } finally {
      h.db.close();
    }
  });

  test('a standalone button answer notifies the recorded owner and returns its receipt', async () => {
    const h = setup();
    try {
      const questionId = 'standalone';
      const sessionId = 'neo:standalone-owner';
      h.db
        .prepare(`INSERT INTO neo_questions (id, session_id, text, kind, created_at)
        VALUES (?, ?, 'Proceed?', 'yesno', 1)`)
        .run(questionId, sessionId);
      let run!: NeoAnswerJob;
      const notes: { recipient: string; note: string }[] = [];
      const registry = createOperationRegistry(
        createNeoQuestionOperations(h.store, (handler) => {
          run = handler;
        })
      );
      const receipt = await invokeOperation(
        registry,
        'neo.question.answer',
        { questionId, answer: 'yes' },
        human
      );
      expect(receipt).toMatchObject({
        kind: 'completed',
        value: {
          ok: true,
          question: { id: questionId, state: 'answered', sessionId, answer: 'yes' },
        },
      });
      const [job] = new JobQueueRepository(h.db).dequeue(NEO_ANSWER_JOB);
      await run(job, async (recipient, _question, note) => {
        notes.push({ recipient, note });
      });
      expect(notes).toEqual([{ recipient: sessionId, note: expect.stringContaining('Proceed?') }]);
    } finally {
      h.db.close();
    }
  });

  test('a relay returns its outcome without entering the manual question route', async () => {
    const h = setup();
    try {
      const op = h.ops['neo.question.ask'];
      const input = op.inputSchema.parse({
        kind: 'relay',
        todoId: h.fix.id,
        text: 'Proceed with the worker plan?',
        options: ['Proceed', 'Revise'],
      });
      expect(await op.execute(input, owner)).toEqual({
        ok: false,
        reason: 'no_worker_question: this todo has no worker question to relay.',
      });
    } finally {
      h.db.close();
    }
  });

  test('refuses a desktop control card; the Mac asks per app instead', async () => {
    const h = setup();
    try {
      const receipt = await h
        .call('neo.question.ask', {
          askId: 'ask',
          todoId: h.fix.id,
          kind: 'desktop_control',
          app: 'Calendar',
          text: 'Allow desktop control for Calendar?',
        })
        .catch((error: unknown) => ({ ok: false, reason: String(error) }));
      expect(receipt).toMatchObject({ ok: false });
      expect(h.store.listQuestions('ask')).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('retains an owner-verified HTML handoff and refuses altered references without replacing the card', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'question-handoff-')));
    const previous = process.env.HYPERNEO_DATA_DIR;
    process.env.HYPERNEO_DATA_DIR = dir;
    process.env.HYPERNEO_WORKER_ROOT = dir;
    const h = setup();
    try {
      const drafts = join(dir, 'handoffs', 'worker', 'drafts');
      mkdirSync(drafts, { recursive: true });
      writeFileSync(join(drafts, 'report.html'), '<h1>Synthetic</h1>');
      const snapshot = await publishHandoff(dir, 'worker', 'report.html');
      if (snapshot.kind !== 'published') throw new Error('publish failed');
      const reference = publicHandoffReference(snapshot.reference);
      const ask = (artifact: typeof reference, replaces?: string) =>
        h.call('neo.question.ask', {
          askId: 'ask',
          kind: 'choice',
          options: ['Continue'],
          text: 'Review this report?',
          artifacts: [artifact],
          ...(replaces ? { replaces } : {}),
        });
      const foreign = { ...reference, daemonId: '00000000-0000-4000-8000-000000000000' };
      expect(await ask(foreign)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('invalid_artifact_reference:'),
      });
      expect(h.store.listQuestions('ask')).toHaveLength(0);
      const accepted = await ask(reference);
      if (!accepted.ok) throw new Error(accepted.reason);
      expect(accepted.question.artifacts).toEqual([reference]);
      expect(JSON.stringify(accepted)).not.toContain(dir);
      expect(h.store.getQuestion(accepted.question.id)?.artifacts).toEqual([reference]);
      chmodSync(snapshot.reference.path, 0o600);
      writeFileSync(snapshot.reference.path, 'tampered');
      expect(await ask(reference, accepted.question.id)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('invalid_artifact_reference:'),
      });
      expect(h.store.getQuestion(accepted.question.id)?.state).toBe('open');
    } finally {
      h.db.close();
      if (previous === undefined) delete process.env.HYPERNEO_DATA_DIR;
      else process.env.HYPERNEO_DATA_DIR = previous;
      delete process.env.HYPERNEO_WORKER_ROOT;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('accepts a second and a third card on one todo and still replaces on request', async () => {
    const h = setup();
    try {
      const first = await h.asked({
        kind: 'choice',
        options: ['Staging', 'Production'],
        text: 'Which environment?',
        todoId: h.fix.id,
      });
      const distinct = {
        askId: 'ask',
        kind: 'choice',
        text: 'Which database?',
        options: ['SQLite', 'Postgres'],
        todoId: h.fix.id,
      };
      const second = await h.call('neo.question.ask', distinct);
      const third = await h.call('neo.question.ask', { ...distinct, text: 'Which region?' });
      expect(second).toMatchObject({ ok: true, question: { text: 'Which database?' } });
      expect(third).toMatchObject({ ok: true, question: { text: 'Which region?' } });
      const open = () =>
        h.store
          .listQuestions('ask')
          .filter((q) => q.state === 'open')
          .map((q) => q.text)
          .sort();
      expect(open()).toEqual(['Which database?', 'Which environment?', 'Which region?']);
      const replacement = await h.call('neo.question.ask', {
        ...distinct,
        text: 'Which cache?',
        replaces: first.id,
      });
      expect(replacement).toMatchObject({ ok: true, question: { text: 'Which cache?' } });
      expect(h.store.getQuestion(first.id)?.state).toBe('retired');
      expect(open()).toEqual(['Which cache?', 'Which database?', 'Which region?']);
    } finally {
      h.db.close();
    }
  });

  test('a todo with several cards waits until the last one is answered', async () => {
    const h = setup();
    try {
      const cards = [];
      for (const text of [
        'Use staging for the service?',
        'Use staging for the database?',
        'Use staging for the region?',
      ])
        cards.push(
          await h.asked({
            kind: 'choice',
            options: ['Staging', 'Production'],
            text,
            todoId: h.fix.id,
          })
        );
      const wait = () =>
        neoTodoWaitReason(
          h.store.getTodo(h.fix.id)!,
          h.store.listTodos('ask'),
          h.store.listQuestions('ask')
        );
      for (const card of cards) {
        expect(wait()).toMatch(/^question_open:/);
        await h.call('neo.question.answer', { questionId: card.id, answer: 'Staging' }, human);
      }
      expect(wait()).toBeNull();
    } finally {
      h.db.close();
    }
  });

  test('concurrent distinct todo questions both open', async () => {
    const h = setup();
    try {
      const results = await Promise.all(
        ['Which environment?', 'Which database?'].map((text) =>
          h.call('neo.question.ask', {
            askId: 'ask',
            kind: 'choice',
            options: ['Staging', 'Production'],
            text,
            todoId: h.fix.id,
          })
        )
      );
      expect(results.filter((result) => result.ok)).toHaveLength(2);
      expect(h.store.listQuestions('ask').filter((q) => q.state === 'open')).toHaveLength(2);
    } finally {
      h.db.close();
    }
  });

  test('the human holds a card and takes it back, each repeatable', async () => {
    const h = setup();
    try {
      const card = await h.asked({
        kind: 'choice',
        options: ['Staging', 'Production'],
        text: 'Which environment?',
        todoId: h.fix.id,
      });
      const hold = (held: boolean) =>
        h.call(
          'neo.question.hold',
          { questionId: card.id, held, requestId: crypto.randomUUID() },
          human
        );
      const first = await hold(true);
      expect(first).toMatchObject({ ok: true, question: { state: 'open' } });
      const heldAt = first.ok ? first.question.heldAt : undefined;
      expect(heldAt).toBeNumber();
      expect(await hold(true)).toMatchObject({ ok: true, question: { heldAt } });
      expect(h.store.getQuestion(card.id)?.heldAt).toBe(heldAt);
      const back = [await hold(false), await hold(false)];
      expect(back.map((r) => r.ok && r.question.heldAt)).toEqual([undefined, undefined]);
      expect(
        await h.call('neo.question.hold', {
          questionId: card.id,
          held: true,
          requestId: crypto.randomUUID(),
        })
      ).toMatchObject({
        ok: false,
      });
    } finally {
      h.db.close();
    }
  });

  test('a held card stays held and keeps its todo waiting until answered', async () => {
    const h = setup();
    try {
      const card = await h.asked({
        kind: 'choice',
        options: ['Staging', 'Production'],
        text: 'Which environment?',
        todoId: h.fix.id,
      });
      await h.call(
        'neo.question.hold',
        { questionId: card.id, held: true, requestId: crypto.randomUUID() },
        human
      );
      h.store.updateTodo(h.store.getTodo(h.rows.id)!, { report: 'Routine activity' }, 10);
      const wait = () =>
        neoTodoWaitReason(
          h.store.getTodo(h.fix.id)!,
          h.store.listTodos('ask'),
          h.store.listQuestions('ask')
        );
      expect(h.store.getQuestion(card.id)?.heldAt).toBeNumber();
      expect(wait()).toMatch(/^question_open:/);
      expect(
        await h.call('neo.question.answer', { questionId: card.id, answer: 'Staging' }, human)
      ).toMatchObject({ ok: true, question: { state: 'answered' } });
      expect(h.store.getQuestion(card.id)?.heldAt).toBeUndefined();
      expect(wait()).toBeNull();
      expect(
        await h.call(
          'neo.question.hold',
          { questionId: card.id, held: true, requestId: crypto.randomUUID() },
          human
        )
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/^question_closed:/) });
    } finally {
      h.db.close();
    }
  });

  test('a delayed hold replayed after the take-back changes nothing', async () => {
    const h = setup();
    try {
      const card = await h.asked({
        kind: 'choice',
        options: ['Staging', 'Production'],
        text: 'Which environment?',
        todoId: h.fix.id,
      });
      const hold = (held: boolean, requestId: string) =>
        h.call('neo.question.hold', { questionId: card.id, held, requestId }, human);
      const first = crypto.randomUUID();
      await hold(true, first);
      await hold(false, crypto.randomUUID());
      const replay = await hold(true, first);
      expect(replay.ok && replay.question.heldAt).toBeUndefined();
      expect(h.store.getQuestion(card.id)?.heldAt).toBeUndefined();
    } finally {
      h.db.close();
    }
  });

  test('a hold that lands after the retire read still keeps the card', async () => {
    const h = setup();
    try {
      const card = await h.asked({
        kind: 'choice',
        options: ['Staging', 'Production'],
        text: 'Which environment?',
        todoId: h.fix.id,
      });
      const read = h.store.getQuestion.bind(h.store);
      h.store.getQuestion = (id) => {
        const before = read(id);
        h.store.getQuestion = read;
        h.store.holdQuestion(id, true, crypto.randomUUID(), 5);
        return before;
      };
      expect(
        await h.call('neo.question.retire', { questionId: card.id, reason: 'Not needed' })
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/^question_held:/) });
      expect(h.store.getQuestion(card.id)).toMatchObject({ state: 'open', heldAt: 5 });
    } finally {
      h.db.close();
    }
  });

  test('Neo cannot retire or replace a card the human holds', async () => {
    const h = setup();
    try {
      const card = await h.asked({
        kind: 'choice',
        options: ['Staging', 'Production'],
        text: 'Which environment?',
        todoId: h.fix.id,
      });
      await h.call(
        'neo.question.hold',
        { questionId: card.id, held: true, requestId: crypto.randomUUID() },
        human
      );
      expect(
        await h.call('neo.question.retire', { questionId: card.id, reason: 'Not needed' })
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/^question_held:/) });
      expect(
        await h.call('neo.question.ask', {
          askId: 'ask',
          kind: 'choice',
          options: ['Continue'],
          text: 'Which region?',
          todoId: h.fix.id,
          replaces: card.id,
        })
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/^question_held:/) });
      expect(h.store.getQuestion(card.id)).toMatchObject({ state: 'open' });
      expect(h.store.getQuestion(card.id)?.heldAt).toBeNumber();
      expect(h.store.listQuestions('ask').map((q) => q.text)).toEqual(['Which environment?']);
    } finally {
      h.db.close();
    }
  });

  test('refuses a choice if its ask settles during source lookup', async () => {
    let entered!: () => void;
    let release!: (value: NonNullable<NeoQuestion['sourceSession']>) => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const source = new Promise<NonNullable<NeoQuestion['sourceSession']>>((resolve) => {
      release = resolve;
    });
    const f = setup(undefined, async () => {
      entered();
      return source;
    });
    try {
      const pending = f.call('neo.question.ask', {
        askId: 'ask',
        kind: 'choice',
        text: 'Worker recommendation',
        options: ['First', 'Second'],
        sourceSession: { adapter: 'codex-desktop', id: 'worker' },
        focused: true,
      });
      await reading;
      f.store.settleMatter(f.store.getMatter('ask')!, 'dropped', 'No longer needed', 2);
      release({
        adapter: 'codex-desktop',
        id: 'worker',
        name: 'Worker',
        label: 'Codex · Worker',
        provider: 'Codex',
        link: 'codex://threads/worker',
      });
      expect(await pending).toEqual({ ok: false, reason: 'ask_settled: this ask is dropped.' });
      expect(f.store.listQuestions('ask').filter((q) => q.state === 'open')).toEqual([]);
      expect(f.store.getMatter('ask')).not.toHaveProperty('focusedSession');
    } finally {
      f.db.close();
    }
  });

  test('refuses an unreadable source without opening or replacing a question', async () => {
    const { asked, call, store } = setup();
    const original = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Keep this question?',
    });
    const before = store.listQuestions('ask');
    expect(before.map((question) => question.id)).toEqual([original.id]);
    const refused = await call('neo.question.ask', {
      askId: 'ask',
      kind: 'choice',
      options: ['Continue'],
      text: 'New worker output?',
      replaces: original.id,
      sourceSession: { adapter: 'codex-desktop', id: 'missing' },
    });
    expect(refused).toMatchObject({
      ok: false,
      reason: expect.stringContaining('source_session_unavailable'),
    });
    expect(store.listQuestions('ask')).toEqual(before);
  });

  test('keeps the explicitly focused session on the ask after card retirement', async () => {
    const { asked, call, store } = setup();
    const sourceSession = { adapter: 'codex-desktop', id: 'discussion' };
    const ordinary = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Ordinary report?',
      sourceSession,
    });
    expect(store.getMatter('ask')).not.toHaveProperty('focusedSession');
    const ready = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Prepared discussion?',
      sourceSession,
      focused: true,
      replaces: ordinary.id,
    });
    const captured = ready.sourceSession;
    expect(store.getMatter('ask')).toMatchObject({ focusedSession: captured });
    await call('neo.question.retire', { questionId: ready.id, reason: 'Discuss directly' });
    await call('neo.question.retire', { questionId: ordinary.id, reason: 'Superseded' });
    await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Unrelated worker?',
      sourceSession: { ...sourceSession, id: 'other' },
    });
    expect(store.getMatter('ask')).toMatchObject({ focusedSession: captured });
    expect(store.getMatters(['ask'])[0]).toMatchObject({ focusedSession: captured });
    expect(store.listMatters(undefined, 10)[0]).toMatchObject({ focusedSession: captured });
  });

  test('refuses a focused card without a single readable session', async () => {
    const { call, store } = setup();
    for (const sourceSession of [undefined, { adapter: 'codex-desktop', id: 'missing' }]) {
      expect(
        await call('neo.question.ask', {
          askId: 'ask',
          kind: 'choice',
          options: ['Continue'],
          text: 'Ready?',
          focused: true,
          sourceSession,
        })
      ).toMatchObject({ ok: false });
    }
    expect(store.listQuestions('ask')).toEqual([]);
    expect(store.getMatter('ask')).not.toHaveProperty('focusedSession');
  });

  test('retains one explicit source session through read, answer and list payloads', async () => {
    const { asked, call, store } = setup();
    const source = { adapter: 'codex-desktop', id: 'source-worker', daemon: 'remote-machine' };
    const question = await asked({
      kind: 'choice',
      text: 'Review the worker output?',
      options: ['Approve'],
      sourceSession: source,
    });
    expect(question).toMatchObject({ sourceSession: source });
    expect(store.getQuestion(question.id)).toMatchObject({ sourceSession: source });
    expect(await call('neo.question.get', { questionId: question.id }, human)).toMatchObject({
      question: { sourceSession: source },
    });
    expect(
      await call('neo.question.answer', { questionId: question.id, answer: 'Approve' }, human)
    ).toMatchObject({
      question: { state: 'answered', answer: ['Approve'], sourceSession: source },
    });
    expect(store.listQuestionsForMatters(['ask'])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: question.id,
          sourceSession: expect.objectContaining(source),
        }),
      ])
    );
    const ordinary = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'No single worker produced this question?',
    });
    expect(ordinary).not.toHaveProperty('sourceSession');
  });

  test('keeps the full detail in document while the card text stays short', async () => {
    const { asked } = setup();
    const card = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Which one?',
      document: 'Long detail',
    });
    expect(card).toMatchObject({ text: 'Which one?', document: 'Long detail' });
  });

  test('keeps registered artifact references on the question card', async () => {
    const artifact = {
      daemonId: '10000000-0000-4000-8000-000000000001',
      artifactId: 'report',
      title: 'Review report',
      kind: 'markdown' as const,
      byteLength: 42,
    };
    const { store, asked, call } = setup((id, caller) =>
      id === artifact.artifactId && caller.sessionId === owner.sessionId ? artifact : null
    );
    for (const changed of [
      { ...artifact, artifactId: 'missing' },
      { ...artifact, title: 'Changed' },
      { ...artifact, daemonId: crypto.randomUUID() },
      { ...artifact, byteLength: 43 },
      { ...artifact, kind: 'html' },
    ]) {
      expect(
        await call('neo.question.ask', {
          askId: 'ask',
          kind: 'choice',
          options: ['Continue'],
          text: 'Review?',
          artifacts: [changed],
        })
      ).toMatchObject({
        ok: false,
        reason: expect.stringContaining('invalid_artifact_reference:'),
      });
    }
    expect(store.listQuestions('ask')).toHaveLength(0);
    const question = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Please review the attached report.?',
      artifacts: [artifact],
    });
    expect(question).toMatchObject({ artifacts: [artifact] });
    expect(store.getQuestion(question.id)).toMatchObject({ artifacts: [artifact] });
    expect(await call('neo.question.get', { questionId: question.id })).toMatchObject({
      question: { artifacts: [artifact] },
    });
    expect(
      await call(
        'neo.question.ask',
        {
          askId: 'ask',
          kind: 'choice',
          options: ['Continue'],
          text: 'Foreign caller?',
          artifacts: [artifact],
        },
        { ...owner, sessionId: 'other' }
      )
    ).toMatchObject({ ok: false });
  });

  test('confirm, choice and reply questions take only their own answers', async () => {
    const { asked, call, told, deliver, seeded } = setup();
    const confirm = await asked({
      kind: 'choice',
      text: 'Use HyperNeo dev-1 instead?',
      options: ['Use HyperNeo dev-1'],
    });
    expect(
      (await call('neo.question.answer', { questionId: confirm.id, answer: 'yes' }, human)).ok
    ).toBe(false);
    await call(
      'neo.question.answer',
      { questionId: confirm.id, answer: 'Use HyperNeo dev-1' },
      human
    );
    const pick = await asked({ kind: 'choice', text: 'Which?', options: ['A', 'B'] });
    expect(
      (await call('neo.question.answer', { questionId: pick.id, answer: ['A', 'B'] }, human)).ok
    ).toBe(false);
    const single = await call('neo.question.answer', { questionId: pick.id, answer: 'B' }, human);
    expect(single.ok && single.question.answer).toEqual(['B']);
    const many = await asked({
      kind: 'choice',
      text: 'Which ones?',
      options: ['A', 'B', 'C'],
      multiple: true,
    });
    const none = await call('neo.question.answer', { questionId: many.id, answer: [] }, human);
    expect(none.ok && none.question.answer).toEqual([]);
    const reply = seeded('What should it say?');
    await call('neo.question.answer', { questionId: reply.id, answer: 'Say hi' }, human);
    await deliver();
    expect(told).toEqual([
      'The human answered "Use HyperNeo dev-1 instead?": 1 (Use HyperNeo dev-1).',
      'The human answered "Which?": 2 (B).',
      'The human answered "Which ones?": none.',
      'The human answered "What should it say?": Say hi.',
    ]);
  });

  test('choice options are numbered 1, 2, 3 in order', async () => {
    const { call, asked, store, told, deliver } = setup();
    const card = await asked({
      kind: 'choice',
      text: 'Which layout?',
      options: ['Keep the list', 'Switch to cards'],
    });
    expect(store.getQuestion(card.id)).not.toHaveProperty('labels');
    await call('neo.question.answer', { questionId: card.id, answer: 'Switch to cards' }, human);
    await deliver();
    expect(told).toEqual(['The human answered "Which layout?": 2 (Switch to cards).']);
  });

  test('choice options carry their own detail and a recommended tag', async () => {
    const { call, asked, store } = setup();
    const card = await asked({
      kind: 'choice',
      text: 'Which hotel?',
      options: ['Park Hyatt', 'Hotel Gracery'],
      details: { 'Hotel Gracery': '12 minutes from the station, 1,600 a night' },
      recommended: 'Hotel Gracery',
    });
    expect(store.getQuestion(card.id)).toMatchObject({
      optionDetails: { 'Hotel Gracery': '12 minutes from the station, 1,600 a night' },
      recommended: 'Hotel Gracery',
      answer: null,
    });
    for (const extra of [{ details: { Gracery: 'cheap' } }, { recommended: 'Option B' }])
      expect(
        await call('neo.question.ask', {
          askId: 'ask',
          kind: 'choice',
          text: 'Which hotel?',
          options: ['Park Hyatt', 'Hotel Gracery'],
          replaces: card.id,
          ...extra,
        })
      ).toMatchObject({ ok: false, reason: expect.stringContaining('option_unknown') });
    expect(store.getQuestion(card.id)?.state).toBe('open');
  });

  test('only the human answers', async () => {
    const { call, seeded } = setup();
    const reply = seeded('Which?');
    expect(await call('neo.question.answer', { questionId: reply.id, answer: 'x' })).toEqual({
      ok: false,
      reason: 'This action needs the user.',
    });
  });

  test('another session reads whether the human answered a question it was told about', async () => {
    const { call, asked } = setup();
    const worker: OperationCaller = { source: 'mcp', sessionId: 'worker-1' };
    const merge = await asked({
      kind: 'choice',
      text: 'Merge it?',
      options: ['Merge'],
    });
    expect(await call('neo.question.get', { questionId: merge.id }, worker)).toMatchObject({
      ok: true,
      question: { state: 'open', answer: null },
      answeredByHuman: false,
    });
    await call('neo.question.answer', { questionId: merge.id, answer: 'Merge' }, human);
    expect(await call('neo.question.get', { questionId: merge.id }, worker)).toMatchObject({
      ok: true,
      question: { text: 'Merge it?', state: 'answered', answer: ['Merge'] },
      answeredByHuman: true,
    });
    expect(await call('neo.question.get', { questionId: 'made-up' }, worker)).toEqual({
      ok: false,
      reason: 'not_found: no such question.',
    });
  });
});

describe("Neo's start question", () => {
  test('an old answered start row reads as the multiple choice it was', async () => {
    const { db, store, call } = setup();
    db.prepare(
      `INSERT INTO neo_questions (id, matter_id, text, kind, options, multiple, todos, state, answer, answered_by, answered_at, created_at)
       VALUES ('old', 'ask', 'Start these 2?', 'start', NULL, 0, '["t1","t2"]', 'answered', '["t1"]', 'button', 2, 2)`
    ).run();
    expect(store.getQuestion('old')).toMatchObject({
      kind: 'choice',
      multiple: true,
      options: ['t1', 't2'],
      answer: ['t1'],
    });
    expect(await call('neo.question.get', { questionId: 'old' })).toMatchObject({
      question: { id: 'old', kind: 'choice' },
    });
  });

  test('start is no longer a card kind Neo can ask', () => {
    const { store, ops } = setup();
    expect(
      ops['neo.question.ask'].inputSchema.safeParse({
        askId: 'ask',
        kind: 'start',
        text: 'Go?',
        retireWhen: pendingTodoCheck,
      }).success
    ).toBe(false);
    expect(store.listQuestions('ask')).toEqual([]);
  });
});

describe('NeoAskTodoRepository.retireQuestions', () => {
  test('retires only the open questions of the ask', async () => {
    const { store, asked, call, seeded } = setup();
    const done = seeded('Done?');
    await call('neo.question.answer', { questionId: done.id, answer: 'yes' }, human);
    const open = await asked({ kind: 'choice', options: ['Continue'], text: 'Open?' });
    store.retireQuestions('ask', 3);
    expect(store.listQuestions('ask').map((q) => [q.id, q.state])).toEqual([
      [done.id, 'answered'],
      [open.id, 'retired'],
    ]);
  });
});

describe('planNeoQuestionAnswer', () => {
  test('refuses a missing question', () => {
    expect(planNeoQuestionAnswer(null, 'yes')).toEqual({
      reason: { ok: false, reason: 'not_found: no such question.' },
    });
  });
});

describe('neoQuestionAnsweredNote', () => {
  test('names a picked option by its letter', () => {
    expect(
      neoQuestionAnsweredNote({
        id: 'q',
        askId: 'a',
        text: 'Which layout?',
        kind: 'choice',
        options: ['List', 'Cards', 'Table'],
        multiple: true,
        noLabel: null,
        yesLabel: null,
        todos: [],
        state: 'answered',
        answer: ['List', 'Table'],
        answeredBy: 'button',
        answeredAt: 1,
        retiredReason: null,
        replacedBy: null,
        createdAt: 1,
      })
    ).toBe('The human answered "Which layout?": 1 (List), 3 (Table).');
  });

  test('says a yes/no answer with its label, and plainly when the card had none', () => {
    const card = {
      id: 'q',
      askId: 'a',
      text: 'Send it?',
      kind: 'yesno' as const,
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todos: [],
      state: 'answered' as const,
      answer: 'yes',
      answeredBy: 'button' as const,
      answeredAt: 1,
      retiredReason: null,
      replacedBy: null,
      createdAt: 1,
    };
    expect(neoQuestionAnsweredNote(card)).toBe('The human answered "Send it?": yes.');
    expect(neoQuestionAnsweredNote({ ...card, answeredBy: 'chat' })).toBe(
      'The human replied in chat to "Send it?"; it was recorded as yes.'
    );
    expect(neoQuestionAnsweredNote({ ...card, answer: 'no' })).toBe(
      'The human answered "Send it?": no.'
    );
    expect(neoQuestionAnsweredNote({ ...card, yesLabel: '发出去' })).toBe(
      'The human answered "Send it?": yes (发出去).'
    );
  });
});

describe('neo.question.retire and replaces', () => {
  test('a standalone replacement keeps its owner and refuses linked todos', () => {
    const { db, store } = setup();
    try {
      const sessionId = 'neo:standalone-owner';
      const draft = {
        text: 'Proceed?',
        kind: 'yesno' as const,
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
      };
      const card = store.askQuestion('standalone', { sessionId }, draft, 1);
      for (const link of [{ todoId: 't1' }, { todos: ['t1'] }]) {
        expect(() => store.replaceQuestion(card, 'invalid', { ...draft, ...link }, 2)).toThrow(
          'A standalone question cannot link todos.'
        );
        expect(store.getQuestion(card.id)).toMatchObject({ state: 'open', sessionId });
        expect(store.getQuestion('invalid')).toBeNull();
      }
      expect(store.replaceQuestion(card, 'replacement', draft, 2)).toMatchObject({
        sessionId,
        todos: [],
      });
      expect(store.getQuestion(card.id)).toMatchObject({
        state: 'retired',
        replacedBy: 'replacement',
      });
      expect(store.getQuestion('replacement')).not.toHaveProperty('askId');
    } finally {
      db.close();
    }
  });

  test('a button-only question stays open until the human answers it', async () => {
    const { db, call, asked } = setup();
    try {
      const input = { kind: 'choice', text: 'Apply?', options: ['Apply'], buttonOnly: true };
      const card = await asked(input);
      expect(card.cause).toBe('card-button-only');
      const refused = { ok: false, reason: expect.stringContaining('human_decision_required:') };
      expect(
        await call('neo.question.ask', { ...input, askId: 'ask', replaces: card.id })
      ).toMatchObject(refused);
      expect(
        await call('neo.question.retire', { questionId: card.id, reason: 'Superseded' })
      ).toMatchObject(refused);
      expect(
        await call('neo.question.answer', { questionId: card.id, answer: ['Apply'] }, human)
      ).toMatchObject({ ok: true, question: { state: 'answered', answeredBy: 'button' } });
    } finally {
      db.close();
    }
  });

  test('refuses buttonOnly on a sign-off card', async () => {
    const { db, call } = setup();
    try {
      expect(
        await call('neo.question.ask', {
          askId: 'ask',
          text: 'Apply?',
          kind: 'choice',
          signoff: true,
          options: ['Apply'],
          buttonOnly: true,
        })
      ).toMatchObject({ ok: false, reason: expect.stringContaining('button_only_kind:') });
    } finally {
      db.close();
    }
  });

  test.each(['proposal', 'relay'] as const)(
    'the human can still answer a %s work decision after Neo tries to retire or replace it',
    async (kind) => {
      const { db, store, call } = setup();
      try {
        const card = store.askQuestion(
          kind === 'proposal' ? proposalQuestionId('ask') : 'relay-card',
          'ask',
          {
            text: 'Proceed?',
            kind: 'yesno',
            options: null,
            multiple: false,
            noLabel: 'No',
            yesLabel: 'Yes',
            ...(kind === 'relay' ? { cause: 'relay-session-proposal' } : {}),
          },
          1
        );
        const refused = { ok: false, reason: expect.stringContaining('human_decision_required:') };
        expect(
          await call('neo.question.ask', {
            askId: 'ask',
            kind: 'choice',
            options: ['Continue'],
            text: 'Replace?',
            replaces: card.id,
          })
        ).toMatchObject(refused);
        expect(
          await call('neo.question.retire', { questionId: card.id, reason: 'No longer needed' })
        ).toMatchObject(refused);
        expect(store.getQuestion(card.id)?.state).toBe('open');
        expect(
          await call('neo.question.answer', { questionId: card.id, answer: 'yes' }, human)
        ).toMatchObject({
          ok: true,
          question: { state: 'answered', answer: 'yes', answeredBy: 'button' },
        });
      } finally {
        db.close();
      }
    }
  );
  test('Neo can retire a regular card using the human’s words', async () => {
    const { store, call, asked, fix: todo } = setup();
    const card = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Approve the merge?',
      todoId: todo.id,
    });
    expect(store.getTodo(todo.id)?.blockedBy).toBe('waiting');
    expect(
      await call('neo.question.retire', {
        questionId: card.id,
        reason: 'The human said the decision is no longer needed.',
      })
    ).toMatchObject({ ok: true, question: { state: 'retired' } });
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'todo', blockedBy: null });
  });

  test('a card on a todo with no work and no check closes only with its todo', async () => {
    const { store, call, asked } = setup();
    const reply = store.addTodo(
      't3',
      'ask',
      { doneWhen: 'Replied', check: null, instruction: null, named: null, title: 'Reply' },
      1
    );
    const card = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Split it?',
      todoId: reply.id,
    });
    expect(await call('neo.question.retire', { questionId: card.id, reason: 'moot' })).toEqual({
      ok: false,
      reason: expect.stringContaining('todo_waiting'),
    });
    store.updateTodo(store.getTodo(reply.id)!, { state: 'removed' }, Date.now());
    expect(
      await call('neo.question.retire', { questionId: card.id, reason: 'moot' })
    ).toMatchObject({ ok: true, question: { state: 'retired' } });
  });

  test('Neo retires a moot open question with its reason, and the ask stops waiting', async () => {
    const { store, call, asked } = setup();
    const moot = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Allow a placeholder key?',
    });
    expect(store.listQuestions('ask').filter((q) => q.state === 'open')).toHaveLength(1);
    const retired = await call('neo.question.retire', {
      questionId: moot.id,
      reason: 'the root cause was found',
    });
    expect(retired).toMatchObject({
      ok: true,
      question: { state: 'retired', retiredReason: 'the root cause was found', replacedBy: null },
    });
    expect(store.listQuestions('ask').filter((q) => q.state === 'open')).toEqual([]);
    expect(await call('neo.question.retire', { questionId: moot.id, reason: 'again' })).toEqual({
      ok: true,
      question: expect.objectContaining({
        id: moot.id,
        state: 'retired',
        retiredReason: 'the root cause was found',
      }),
    });
    expect(store.getQuestion(moot.id)).toMatchObject({
      state: 'retired',
      retiredReason: 'the root cause was found',
    });
  });

  test('asking with replaces retires the old question as replaced and opens the new one', async () => {
    const { store, call, asked } = setup();
    const old = await asked({
      kind: 'choice',
      options: ['Continue'],
      text: 'Allow a placeholder key?',
    });
    const next = await asked({
      kind: 'choice',
      text: 'Use the dev proxy instead?',
      options: ['Switch'],
      replaces: old.id,
    });
    expect(store.getQuestion(old.id)).toMatchObject({
      state: 'retired',
      retiredReason: 'replaced by the new question',
      replacedBy: next.id,
    });
    expect(
      store
        .listQuestions('ask')
        .filter((q) => q.state === 'open')
        .map((q) => q.id)
    ).toEqual([next.id]);
    store.retireQuestion(next, 'next case', null, 4);
    const again = await call('neo.question.ask', {
      askId: 'ask',
      kind: 'choice',
      options: ['Continue'],
      text: 'Again?',
      replaces: old.id,
    });
    expect(again).toMatchObject({ ok: true, question: { text: 'Again?', state: 'open' } });
    expect(store.getQuestion(old.id)).toMatchObject({
      state: 'retired',
      retiredReason: 'replaced by the new question',
      replacedBy: next.id,
    });
  });

  test("never replaces another ask's question or a missing one, and asks nothing then", async () => {
    const { store, call, asked } = setup();
    store.openMatter({
      id: 'other',
      projectId: null,
      sessionId: 'neo-a',
      originMessageId: 'm2',
      title: 'Other',
      request: 'Other',
      createdAt: 1,
    });
    const elsewhere = (
      await call('neo.question.ask', {
        askId: 'other',
        kind: 'choice',
        options: ['Continue'],
        text: 'Elsewhere?',
      })
    ).ok
      ? store.listQuestions('other')[0]
      : null;
    await asked({ kind: 'choice', options: ['Continue'], text: 'Here?' });
    expect(
      await call('neo.question.ask', {
        askId: 'ask',
        kind: 'choice',
        options: ['Continue'],
        text: 'Swap?',
        replaces: elsewhere!.id,
      })
    ).toEqual({
      ok: false,
      reason: `other_ask: question ${elsewhere!.id} belongs to another ask; replace only this ask's.`,
    });
    expect(
      await call('neo.question.ask', {
        askId: 'ask',
        kind: 'choice',
        options: ['Continue'],
        text: 'Swap?',
        replaces: 'nope',
      })
    ).toEqual({ ok: false, reason: 'not_found: no question nope.' });
    expect(store.getQuestion(elsewhere!.id)?.state).toBe('open');
    expect(store.listQuestions('ask').map((q) => q.text)).toEqual(['Here?']);
  });
});

describe('question reference gates warn or omit instead of refusing', () => {
  test('omits reply references that are not received human inputs instead of refusing', async () => {
    const received = new Set(['22222222-2222-4222-8222-222222222222']);
    const { call, store, db } = setup(undefined, undefined, (_caller, ids) =>
      ids.filter((id) => received.has(id))
    );
    try {
      const valid = '22222222-2222-4222-8222-222222222222';
      const stale = '33333333-3333-4333-8333-333333333333';
      const mixed = await call('neo.question.ask', {
        askId: 'ask',
        kind: 'choice',
        options: ['Continue'],
        text: 'Which one?',
        replyTo: [valid, stale],
      });
      expect(mixed).toMatchObject({ ok: true, question: { state: 'open', replyTo: [valid] } });
      const onlyStale = await call('neo.question.ask', {
        askId: 'ask',
        kind: 'choice',
        options: ['Continue'],
        text: 'Only stale?',
        replyTo: [stale],
        replaces: mixed.ok ? mixed.question.id : undefined,
      });
      expect(onlyStale).toMatchObject({ ok: true, question: { state: 'open', replyTo: [valid] } });
      expect(store.listQuestions('ask')).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test('asking with replaces naming an answered question opens the new one and leaves the answer', async () => {
    const { store, call, seeded } = setup();
    const old = seeded('Pick a port?');
    await call('neo.question.answer', { questionId: old.id, answer: '9311' }, human);
    const next = await call('neo.question.ask', {
      askId: 'ask',
      kind: 'choice',
      options: ['Continue'],
      text: 'Pick a port for the rerun?',
      replaces: old.id,
    });
    expect(next).toMatchObject({ ok: true, question: { state: 'open' } });
    expect(store.getQuestion(old.id)).toMatchObject({
      state: 'answered',
      answer: '9311',
      replacedBy: null,
    });
    expect(store.listQuestions('ask').filter((q) => q.state === 'open')).toHaveLength(1);
  });

  test('retiring an answered question leaves the recorded answer untouched', async () => {
    const { store, call, asked } = setup();
    const decided = await asked({
      kind: 'choice',
      text: 'Merge it?',
      options: ['Merge'],
    });
    await call('neo.question.answer', { questionId: decided.id, answer: 'Merge' }, human);
    const retired = await call('neo.question.retire', {
      questionId: decided.id,
      reason: 'tidying up',
    });
    expect(retired).toMatchObject({
      ok: true,
      question: { id: decided.id, state: 'answered', answer: ['Merge'] },
    });
    expect(store.getQuestion(decided.id)).toMatchObject({
      state: 'answered',
      answer: ['Merge'],
      retiredReason: null,
    });
  });
});

describe('todo-owned question cards', () => {
  test('retains a linked card when done and retires it when removed', async () => {
    const h = setup();
    try {
      const bound = await h.asked({
        kind: 'choice',
        options: ['Staging', 'Production'],
        text: 'Which rows?',
        todoId: h.fix.id,
      });
      const other = h.seeded('Which style?', h.rows.id);
      const general = h.seeded('Anything else?');
      expect(bound).toMatchObject({ todoId: h.fix.id });
      h.store.updateTodo(h.fix, { state: 'blocked', blockedBy: 'failure' }, 3);
      expect(h.store.getQuestion(bound.id)?.state).toBe('open');
      h.store.updateTodo(h.fix, { state: 'done' }, 4);
      expect(h.store.getQuestion(bound.id)?.state).toBe('open');
      h.store.updateTodo(h.store.getTodo(h.fix.id)!, { state: 'removed' }, 5);
      expect(h.store.getQuestion(bound.id)?.state).toBe('retired');
      expect(h.store.getQuestion(other.id)?.state).toBe('open');
      expect(h.store.getQuestion(general.id)?.state).toBe('open');
    } finally {
      h.db.close();
    }
  });
  test('recompute retires missing-todo cards and preserves done-todo cards without a new state write', async () => {
    const h = setup();
    try {
      const gone = await h.asked({
        kind: 'choice',
        options: ['Staging', 'Production'],
        text: 'Gone?',
        todoId: h.fix.id,
      });
      const done = h.seeded('Done?', h.rows.id);
      h.db.prepare('DELETE FROM neo_todos WHERE id = ?').run(h.fix.id);
      h.db.prepare("UPDATE neo_todos SET state = 'done' WHERE id = ?").run(h.rows.id);
      await h.store.recompute(
        h.store.getTodo(h.rows.id)!,
        {},
        5,
        { state: 'no_opinion' },
        async () => {}
      );
      expect(h.store.getQuestion(gone.id)?.state).toBe('retired');
      expect(h.store.getQuestion(done.id)?.state).toBe('open');
    } finally {
      h.db.close();
    }
  });
  test('records a foreign or settled reference while opening an ask-level question', async () => {
    const h = setup();
    try {
      h.store.openMatter({
        id: 'foreign',
        projectId: null,
        sessionId: 'neo-a',
        originMessageId: 'foreign-message',
        title: 'Foreign',
        request: 'Other request',
        createdAt: 1,
      });
      h.store.updateTodo(h.fix, { state: 'removed' }, 3);
      h.db.prepare('UPDATE neo_todos SET matter_id = ? WHERE id = ?').run('foreign', h.rows.id);
      for (const todoId of ['unknown', h.fix.id, h.rows.id]) {
        const result = await h.call('neo.question.ask', {
          askId: 'ask',
          kind: 'choice',
          options: ['Continue'],
          text: 'Which?',
          todoId,
        });
        expect(result).toMatchObject({
          ok: true,
          records: [expect.stringContaining('todo_closed:')],
        });
        expect(result.ok ? (result.question.todoId ?? null) : false).toBeNull();
        if (result.ok) h.store.retireQuestion(result.question, 'next case', null, 4);
      }
    } finally {
      h.db.close();
    }
  });
});
