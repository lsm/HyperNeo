import { approveMatter } from '../../helpers/approved-matter.ts';
import { todoWork } from '../../helpers/todo-work.ts';
import { describe, expect, test } from 'bun:test';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoPublicationRepository } from '../../../../src/storage/repositories/neo-publication-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import {
  createNeoTodoOperations,
  type NeoTodoControls,
} from '../../../../src/lib/neo/todo-operations.ts';
import { resolveNeoInputMatter, type NeoInputReads } from '../../../../src/lib/neo/input-matter.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';

const conversationId = 'b0b5d1de-49a4-4f0e-9a3f-2f6f2a0d8f11';
const session = `neo:${conversationId}`;
const owner: OperationCaller = { source: 'mcp', sessionId: session, role: 'neo' };

function setup() {
  const db = new Database(':memory:');
  createTables(db);
  runMigrations(db, () => {});
  const store = new NeoAskTodoRepository(db);
  const publications = new NeoPublicationRepository(db);
  const inputs = new Map<string, NeoConversationAsk>();
  const human = (words: string, replyTo?: NeoConversationAsk['replyTo']) => {
    const id = crypto.randomUUID();
    inputs.set(id, {
      conversationId,
      requestId: id,
      askOrigin: { sessionId: session, messageId: id },
      content: words,
      sequence: inputs.size + 1,
      createdAt: new Date(0).toISOString(),
      ...(replyTo ? { replyTo } : {}),
    });
    return id;
  };
  const reads: NeoInputReads = {
    input: (_caller, id) => inputs.get(id) ?? null,
    publication: (id) => publications.get(conversationId, id),
  };
  const open = (id: string, title: string) =>
    store.openMatter({
      id,
      sessionId: session,
      originMessageId: null,
      projectId: null,
      title,
      sourcePlan: null,
      request: 'Synthetic',
      createdAt: 1,
    });
  const slow = open('slow-sql', 'Slow sdk_messages SQL');
  const questionOps = createNeoQuestionOperations(
    store,
    async () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    reads
  );
  const askOp = questionOps.find((op) => op.name === 'neo.question.ask')!;
  const ask = async (input: Record<string, unknown>) =>
    (await askOp.execute(
      askOp.inputSchema.parse({
        retireWhen: pendingTodoCheck,
        kind: 'reply',
        text: 'Which button?',
        ...input,
      }),
      owner
    )) as { ok: true; question: NeoQuestion; records?: string[] } | { ok: false; reason: string };
  const controls = {
    resolveTarget: async (ref) => ({ value: ref }),
    desktopAppName: async (bundleId: string) =>
      ({ 'com.google.Chrome': 'Google Chrome', 'com.apple.mail': 'Mail' })[bundleId] ?? null,
    advance: async () => {},
  } as unknown as NeoTodoControls;
  const todoOps = createNeoTodoOperations(
    store,
    new NeoTodoSessionRepository(db),
    controls,
    () => createTodoCheckPacks(db),
    () => null,
    undefined,
    reads
  );
  const addOp = todoOps.find((op) => op.name === 'neo.todo.add')!;
  const add = async (input: Record<string, unknown>) =>
    (await addOp.execute(
      addOp.inputSchema.parse({
        ...todoWork,
        title: 'Fix the two Open buttons',
        instruction: 'Fix both buttons.',
        check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'q' } },
        plan: false,
        after: [],
        ...input,
      }),
      owner
    )) as
      | { ok: true; todo?: { askId: string }; records?: string[] }
      | { ok: false; reason: string };
  return { db, store, publications, human, reads, slow, open, ask, add };
}

describe('neo ask binding from human input', () => {
  test('a plain follow-up binds to an open ask and later input-only calls reuse it', async () => {
    const f = setup();
    try {
      const input = f.human('Also check the count query');
      const first = await f.add({ input, askId: f.slow.id });
      expect(first.ok && first.todo?.askId).toBe(f.slow.id);
      const repeated = await f.add({ input, title: 'Check the count result' });
      expect(repeated.ok && repeated.todo?.askId).toBe(f.slow.id);
      const question = await f.ask({ input });
      expect(question.ok && question.question.askId).toBe(f.slow.id);
      expect(f.store.listOpenMatters()).toHaveLength(1);
      expect(
        f.db
          .prepare('SELECT matter_id FROM neo_ask_inputs WHERE session_id = ? AND message_id = ?')
          .get(session, input)
      ).toEqual({ matter_id: f.slow.id });
    } finally {
      f.db.close();
    }
  });

  test('a direct human message approves its desktop apps for that todo only', async () => {
    const f = setup();
    try {
      const input = f.human('Use Chrome to find the March invoice');
      const added = await f.add({ sourcePlan: null, input, desktopApps: ['com.google.Chrome'] });
      if (!added.ok || !added.todo) throw new Error('add failed');
      expect(f.store.listTodos(added.todo.askId)[0]?.desktopApps).toEqual([
        { bundleId: 'com.google.Chrome', name: 'Google Chrome', seen: 'all' },
      ]);
      expect(f.store.getMatter(added.todo.askId)?.desktopApps).toBeUndefined();
      const again = await f.add({
        askId: added.todo.askId,
        title: 'Open the invoice',
        desktopApps: ['com.google.Chrome'],
      });
      expect(again.ok).toBe(false);
      expect(f.store.listTodos(added.todo.askId)).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  test('a standalone card reply cannot approve desktop apps', async () => {
    const f = setup();
    try {
      const request = f.human('There are two Open buttons on the card');
      const asked = await f.ask({ input: request, sourcePlan: null });
      if (!asked.ok) throw new Error(asked.reason);
      const input = f.human('Yes, Chrome', { kind: 'question', id: asked.question.id });
      expect(
        await f.add({ input, sourcePlan: null, desktopApps: ['com.google.Chrome'] })
      ).toMatchObject({ ok: false, reason: expect.stringContaining('card_reply') });
      expect(f.store.listOpenMatters()).toEqual([f.slow]);
    } finally {
      f.db.close();
    }
  });

  test('a direct request opens its ask with the topic and no card, and a follow-up keeps it', async () => {
    const f = setup();
    try {
      const input = f.human('Book the dentist for Friday');
      const first = await f.add({ sourcePlan: null, input, topic: '健康' });
      if (!first.ok || !first.todo) throw new Error('add failed');
      expect(f.store.getMatter(first.todo.askId)).toMatchObject({ topic: '健康', status: 'open' });
      expect(f.store.listQuestions(first.todo.askId)).toEqual([]);
      const again = await f.add({ input, topic: '其他', title: 'Add it to the calendar' });
      expect(again.ok && again.todo?.askId).toBe(first.todo.askId);
      expect(f.store.getMatter(first.todo.askId)?.topic).toBe('健康');
    } finally {
      f.db.close();
    }
  });

  test.each(['settled', 'foreign', 'unknown'] as const)(
    'a %s target refuses binding without writing an ask or input link',
    async (kind) => {
      const f = setup();
      try {
        const input = f.human('Also check the count query');
        if (kind === 'settled') f.store.settleMatter(f.slow, 'done', 'Finished', 2);
        if (kind === 'foreign')
          f.db
            .prepare('UPDATE neo_matters SET session_id = ? WHERE id = ?')
            .run('neo:other', f.slow.id);
        const before = f.store.listMatters(null, 10).length;
        const result = await f.add({ input, askId: kind === 'unknown' ? 'missing' : f.slow.id });
        expect(result).toMatchObject({
          ok: false,
          reason: expect.stringContaining(kind === 'settled' ? 'ask_settled' : 'not_owned'),
        });
        expect(f.store.listMatters(null, 10)).toHaveLength(before);
        expect(f.db.prepare('SELECT COUNT(*) AS count FROM neo_ask_inputs').get()).toEqual({
          count: 0,
        });
        expect(f.store.listTodos(f.slow.id)).toEqual([]);
      } finally {
        f.db.close();
      }
    }
  );

  test('competing bindings retain the winner and name it in the refusal', async () => {
    const f = setup();
    try {
      const other = f.open('other', 'Other request');
      const input = f.human('Also check the count query');
      const results = await Promise.all([
        f.add({ input, askId: f.slow.id }),
        f.add({ input, askId: other.id }),
      ]);
      const winner = results.find((result) => result.ok);
      const loser = results.find((result) => !result.ok);
      expect(winner?.ok && winner.todo?.askId).toBe(f.slow.id);
      expect(loser).toMatchObject({
        ok: false,
        reason: expect.stringContaining(`ask_mismatch: input ${input} belongs to ask ${f.slow.id}`),
      });
      expect(f.store.listTodos(other.id)).toEqual([]);
      expect(f.db.prepare('SELECT matter_id FROM neo_ask_inputs').all()).toEqual([
        { matter_id: f.slow.id },
      ]);
    } finally {
      f.db.close();
    }
  });

  test('an insert racing a stale decision preserves the other binding', async () => {
    const f = setup();
    try {
      const other = f.open('other', 'Other request');
      const input = f.human('Also check the count query');
      const bind = f.store.claimNeoInputMatter.bind(f.store);
      let interleave = true;
      f.store.claimNeoInputMatter = async (...args) => {
        if (interleave) {
          interleave = false;
          expect(
            await resolveNeoInputMatter(
              f.store,
              f.reads,
              owner,
              { input, matterId: other.id },
              'Other'
            )
          ).toEqual({ value: { matterId: other.id } });
        }
        return bind(...args);
      };
      const result = await resolveNeoInputMatter(
        f.store,
        f.reads,
        owner,
        { input, matterId: f.slow.id },
        'Slow'
      );
      expect(result).toMatchObject({
        reason: {
          ok: false,
          reason: expect.stringContaining(
            `ask_mismatch: input ${input} belongs to ask ${other.id}`
          ),
        },
      });
      expect(f.db.prepare('SELECT matter_id FROM neo_ask_inputs').all()).toEqual([
        { matter_id: other.id },
      ]);
    } finally {
      f.db.close();
    }
  });

  test.each(['settled', 'missing', 'foreign'] as const)(
    'a target made %s after planning refuses the claim with its current reason',
    async (kind) => {
      const f = setup();
      try {
        const input = f.human('Also check the count query');
        const claim = f.store.claimNeoInputMatter.bind(f.store);
        f.store.claimNeoInputMatter = async (...args) => {
          if (kind === 'settled') f.store.settleMatter(f.slow, 'done', 'Finished', 2);
          if (kind === 'missing')
            f.db.prepare('DELETE FROM neo_matters WHERE id = ?').run(f.slow.id);
          if (kind === 'foreign')
            f.db
              .prepare('UPDATE neo_matters SET session_id = ? WHERE id = ?')
              .run('neo:other', f.slow.id);
          return claim(...args);
        };
        const result = await f.add({ input, askId: f.slow.id });
        expect(result).toMatchObject({
          ok: false,
          reason: expect.stringContaining(kind === 'settled' ? 'ask_settled' : 'not_owned'),
        });
        expect(f.db.prepare('SELECT COUNT(*) AS count FROM neo_ask_inputs').get()).toEqual({
          count: 0,
        });
        expect(f.store.findMatter(session, input, null)).toBeNull();
        expect(f.store.listTodos(f.slow.id)).toEqual([]);
      } finally {
        f.db.close();
      }
    }
  );

  test('a settled binding lets input-only calls open and reuse a new ask', async () => {
    const f = setup();
    try {
      const input = f.human('Also check the count query');
      expect((await f.add({ input, askId: f.slow.id })).ok).toBe(true);
      f.store.settleMatter(f.slow, 'done', 'Finished', 2);
      const next = await f.add({ sourcePlan: null, input, title: 'Check again' });
      expect(next.ok && next.todo?.askId).toBeTruthy();
      if (!next.ok || !next.todo) throw new Error('The follow-up did not open a new ask');
      expect(next.todo.askId).not.toBe(f.slow.id);
      const repeated = await f.add({ input, title: 'Verify again' });
      expect(repeated.ok && repeated.todo?.askId).toBe(next.todo.askId);
      expect(f.store.getMatter(f.slow.id)?.status).toBe('done');
      expect(f.store.listOpenMatters()).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  test('an inactive settled binding can continue a different open ask', async () => {
    const f = setup();
    try {
      const input = f.human('Also check the count query');
      expect((await f.add({ input, askId: f.slow.id })).ok).toBe(true);
      f.store.settleMatter(f.slow, 'done', 'Finished', 2);
      const other = f.open('other', 'New request');
      const rebound = await f.add({ input, askId: other.id });
      expect(rebound.ok && rebound.todo?.askId).toBe(other.id);
      const repeated = await f.add({ input, title: 'Check the result' });
      expect(repeated.ok && repeated.todo?.askId).toBe(other.id);
      expect(f.store.getMatter(f.slow.id)?.status).toBe('done');
    } finally {
      f.db.close();
    }
  });

  test.each(['open', 'bind'] as const)(
    'concurrent input-only and explicit binding choose one owner when %s claims first',
    async (first) => {
      const f = setup();
      try {
        const input = f.human('Also check the count query');
        const claim = f.store.claimNeoInputMatter.bind(f.store);
        let release: () => void = () => {};
        const claimed = new Promise<void>((resolve) => {
          release = resolve;
        });
        f.store.claimNeoInputMatter = async (request) => {
          const goesFirst = (first === 'bind') === Boolean(request.matterId);
          if (!goesFirst) await claimed;
          const winner = await claim(request);
          if (goesFirst) release();
          return winner;
        };
        const results = await Promise.all([
          f.add({ sourcePlan: null, input, title: 'Check the query' }),
          f.add({ input, askId: f.slow.id, title: 'Check the count' }),
        ]);
        const accepted = results.flatMap((result) =>
          result.ok && result.todo ? [result.todo.askId] : []
        );
        expect(new Set(accepted).size).toBe(1);
        if (first === 'bind') {
          expect(results.every((result) => result.ok)).toBe(true);
          expect(accepted).toEqual([f.slow.id, f.slow.id]);
        } else {
          expect(results[1]).toMatchObject({
            ok: false,
            reason: expect.stringContaining(`belongs to ask ${accepted[0]}`),
          });
        }
        const repeated = await f.add({ input, title: 'Check again' });
        expect(repeated.ok && repeated.todo?.askId).toBe(accepted[0]);
        expect(f.store.listOpenMatters()).toHaveLength(accepted[0] === f.slow.id ? 1 : 2);
      } finally {
        f.db.close();
      }
    }
  );

  test('a failed input link rolls back its newly opened ask', async () => {
    const f = setup();
    try {
      const input = f.human('Make the query faster');
      f.db.exec(`CREATE TRIGGER refuse_input_link BEFORE INSERT ON neo_ask_inputs
        BEGIN SELECT RAISE(ABORT, 'Synthetic link failure'); END`);
      await expect(f.add({ sourcePlan: null, input })).rejects.toThrow('Synthetic link failure');
      expect(f.store.listOpenMatters().map((ask) => ask.id)).toEqual([f.slow.id]);
      expect(f.store.findMatter(session, input, null)).toBeNull();
      expect(await f.store.findInputMatter(session, input)).toBeNull();
    } finally {
      f.db.close();
    }
  });

  test('parallel input-only calls open one ask for their shared human message', async () => {
    const f = setup();
    try {
      const input = f.human('Make the query faster');
      const results = await Promise.all([
        f.add({ sourcePlan: null, input, title: 'Index the query' }),
        f.add({ sourcePlan: null, input, title: 'Check the query result' }),
      ]);
      const askIds = results.map((result) => result.ok && result.todo?.askId);
      expect(askIds[0]).toBeTruthy();
      expect(askIds[1]).toBe(askIds[0]);
      expect(f.store.listOpenMatters()).toHaveLength(2);
    } finally {
      f.db.close();
    }
  });

  test('a standalone chat answer names the human input that can open work', async () => {
    const f = setup();
    try {
      const input = f.human('There are two Open buttons on the card');
      const result = await f.ask({ input, sourcePlan: null });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.question.askId).toBeUndefined();
      const answer = f.human('The second one', { kind: 'question', id: result.question.id });
      expect(await f.add({ input: answer, sourcePlan: null })).toEqual({
        ok: false,
        reason: `card_reply: this message answered a card; it opens no work. Use the input this card served: ${input}.`,
      });
      expect(f.store.listOpenMatters()).toEqual([f.slow]);
      const todo = await f.add({ input, sourcePlan: null });
      if (!todo.ok || !todo.todo) throw new Error('The original request did not open work');
      expect(f.store.getMatter(todo.todo.askId)?.originMessageId).toBe(input);
    } finally {
      f.db.close();
    }
  });

  test('a reply to a question binds to that question’s ask', async () => {
    const f = setup();
    try {
      const other = f.open('other', 'Other request');
      const asked = await f.ask({ askId: f.slow.id });
      if (!asked.ok) throw new Error(asked.reason);
      const input = f.human('Use the index', { kind: 'question', id: asked.question.id });
      expect(await f.add({ input, askId: other.id })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('ask_mismatch'),
      });
      const added = await f.add({ input, askId: f.slow.id });
      expect(added.ok && added.todo?.askId).toBe(f.slow.id);
    } finally {
      f.db.close();
    }
  });

  test('a reply to a question on a settled ask is told to propose, not to pass input again', async () => {
    const f = setup();
    try {
      const asked = await f.ask({ askId: f.slow.id });
      if (!asked.ok) throw new Error(asked.reason);
      const input = f.human('Use the index', { kind: 'question', id: asked.question.id });
      f.store.settleMatter(f.slow, 'done', 'Finished', 2);
      expect(await f.add({ input })).toEqual({
        ok: false,
        reason:
          'ask_settled: this ask is done; the todo was not added. Use neo.matter.propose with a new title.',
      });
      expect(f.store.listTodos(f.slow.id)).toEqual([]);
    } finally {
      f.db.close();
    }
  });

  test('the human message and replies to it still reach their ask once it has a goal', async () => {
    const f = setup();
    try {
      const origin = f.human('Grow the guide');
      f.store.openMatter({
        id: 'goal-ask',
        sessionId: session,
        originMessageId: origin,
        projectId: null,
        title: 'Grow the guide',
        sourcePlan: null,
        request: 'Grow the guide',
        createdAt: 1,
      });
      f.db.exec(
        "INSERT INTO neo_goals (id, owner_session_id, title, created_at, updated_at) VALUES ('goal', 'neo:synthetic', 'Grow', 1, 1); UPDATE neo_matters SET goal_id = 'goal' WHERE id = 'goal-ask'"
      );
      const again = await f.add({ input: origin });
      expect(again.ok && again.todo?.askId).toBe('goal-ask');
      const reply = f.human('Also this', { kind: 'message', id: origin, author: 'user' });
      const replied = await f.add({ input: reply, title: 'Also this' });
      expect(replied.ok && replied.todo?.askId).toBe('goal-ask');
    } finally {
      f.db.close();
    }
  });

  test('a reply to a Neo message tied to an ask binds to that ask', async () => {
    const f = setup();
    try {
      const origin = f.human('Make the query fast');
      const bound = await resolveNeoInputMatter(
        f.store,
        f.reads,
        owner,
        { input: origin },
        'Speed'
      );
      if ('reason' in bound) throw new Error(bound.reason.reason);
      const publicationId = crypto.randomUUID();
      const told = f.publications.append({
        conversationId,
        publicationId,
        askOrigin: { sessionId: session, messageId: origin },
        shortText: 'Working on it',
        fullText: 'Working on it',
        links: [],
      });
      expect(told.accepted).toBe(true);
      const input = f.human('Also the count query', {
        kind: 'message',
        id: publicationId,
        author: 'neo',
      });
      const again = await resolveNeoInputMatter(f.store, f.reads, owner, { input }, 'Count');
      expect(again).toEqual({ value: { matterId: bound.value.matterId } });
    } finally {
      f.db.close();
    }
  });

  test('askId alone stays valid; unknown input and neither field are rejected', async () => {
    const f = setup();
    try {
      approveMatter(f.store, f.slow);
      const existing = await f.add({ askId: f.slow.id });
      expect(existing.ok && existing.todo?.askId).toBe(f.slow.id);
      const unknown = await f.add({ input: crypto.randomUUID() });
      expect(unknown.ok ? '' : unknown.reason).toContain('unknown_input');
      expect(() => f.store.listMatters(null, 10)).not.toThrow();
      expect(await resolveNeoInputMatter(f.store, f.reads, owner, {}, 't')).toEqual({
        reason: {
          ok: false,
          reason: expect.stringContaining('input_required'),
        },
      });
    } finally {
      f.db.close();
    }
  });
});
