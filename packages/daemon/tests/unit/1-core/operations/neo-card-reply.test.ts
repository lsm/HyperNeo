import { pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import type { MessageHub } from '@hyperneo/shared';
import { readNeoPublications } from '../../../../../web/src/neo/publication-client.ts';
import { describe, expect, test, spyOn } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoPublicationRepository } from '../../../../src/storage/repositories/neo-publication-repository.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';

const conversationId = 'e18b6e82-9847-4b12-b61b-921377e8e61d';
const human1 = 'd69afc04-c504-4f78-b093-dc4b90372b45';
const human2 = 'ea5ba7fc-2f15-48ac-8f75-fcf91244c33d';
const owner: OperationCaller = { source: 'mcp', sessionId: `neo:${conversationId}`, role: 'neo' };
function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    sessionId: owner.sessionId!,
    originMessageId: human1,
    projectId: null,
    title: '#8442 sign-off',
    request: 'Synthetic',
    createdAt: 1,
  });
  const publications = new NeoPublicationRepository(db);
  const ops = createNeoQuestionOperations(
    store,
    async () => {},
    (_caller, ids) => ids.filter((id) => [human1, human2].includes(id)),
    undefined,
    undefined,
    (caller, ids) => {
      const sourceMessageIds = ids ?? (caller.consumedInputId ? [caller.consumedInputId] : []);
      return sourceMessageIds.length
        ? { conversationId, sourceMessageIds, language: 'zh-Hans' }
        : null;
    }
  );
  const op = ops.find((op) => op.name === 'neo.question.ask')!;
  const ask = async (input: Record<string, unknown>, caller = owner) =>
    (await op.execute(
      op.inputSchema.parse({
        retireWhen: pendingTodoCheck,
        askId: 'ask',
        kind: 'choice',
        options: ['Keep', 'Change'],
        text: 'How should we sign off?',
        ...input,
      }),
      caller
    )) as { ok: boolean; question: NeoQuestion };
  return { db, store, publications, ask, ops, rows: () => publications.list(conversationId)! };
}

describe('cardReplyQuestion', () => {
  test('reads only card replies, however long the chat is, and only in its own chat', async () => {
    const f = setup();
    try {
      for (let index = 0; index < 50; index++)
        f.publications.append({
          conversationId,
          publicationId: crypto.randomUUID(),
          shortText: `Post ${index}`,
          fullText: `Post ${index}`,
          links: [],
        });
      const mutationId = crypto.randomUUID();
      const context = { conversationId, sourceMessageIds: [human1], language: 'en' as const };
      const written = f.store.writeCardReply(context, mutationId, () =>
        f.store.askQuestion(
          'card',
          { sessionId: owner.sessionId! },
          {
            text: 'Check first?',
            kind: 'yesno',
            options: null,
            multiple: false,
            yesLabel: null,
            noLabel: null,
          },
          1
        )
      );
      expect(written?.id).toBe('card');
      const prepare = spyOn(f.db, 'prepare');
      const found = f.store.cardReplyQuestion(conversationId, mutationId);
      const sql = prepare.mock.calls.map(([text]) => text).find((text) => /cardReply/.test(text))!;
      prepare.mockRestore();
      expect(found?.id).toBe('card');
      const plan = f.db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(conversationId, mutationId, mutationId) as { detail: string }[];
      expect(plan[0].detail).toContain('idx_neo_publications_card_replies');
      expect(f.store.cardReplyQuestion(crypto.randomUUID(), mutationId)).toBeNull();
      expect(f.store.cardReplyQuestion(conversationId, crypto.randomUUID())).toBeNull();
    } finally {
      f.db.close();
    }
  });
});

describe('card reply notices', () => {
  test('only a standalone card can publish without an ask, and replacements retain the row', async () => {
    const f = setup();
    try {
      const attached = await f.ask({});
      const draft = {
        text: 'Should we check first?',
        kind: 'yesno' as const,
        options: null,
        multiple: false,
        yesLabel: 'Run the check',
        noLabel: 'Skip the check',
      };
      const receipt = {
        conversationId,
        publicationId: crypto.randomUUID(),
        fullText: draft.text,
        links: [],
        cardReply: {
          sourceMessageIds: [human1],
          questionId: 'missing',
          mutationId: crypto.randomUUID(),
        },
      };
      for (const id of [attached.question.id, 'missing']) {
        expect(
          f.publications.append({
            ...receipt,
            cardReply: { ...receipt.cardReply, questionId: id },
          })
        ).toEqual({ accepted: false, reason: 'invalid_publication' });
      }
      const context = { conversationId, sourceMessageIds: [human1], language: 'en' as const };
      const first = f.store.writeCardReply(context, receipt.cardReply.mutationId, () =>
        f.store.askQuestion('first', { sessionId: owner.sessionId! }, draft, 1)
      );
      expect(f.rows()[0].cardReply).toEqual({ ...receipt.cardReply, questionId: 'first' });
      expect(f.store.writeCardReply(context, receipt.cardReply.mutationId, () => null)).toEqual(
        first
      );
      expect(f.rows()).toHaveLength(1);
      const nextMutation = crypto.randomUUID();
      f.store.writeCardReply(context, nextMutation, () => {
        const next = f.store.askQuestion(
          'next',
          { sessionId: owner.sessionId! },
          {
            ...draft,
            kind: 'choice',
            options: ['Check', 'Skip'],
            optionDetails: { Check: 'Smoke test' },
            multiple: true,
          },
          2
        );
        f.store.retireQuestion(first!, 'Replaced', next.id, 2);
        return next;
      });
      expect(f.rows()).toHaveLength(1);
      expect(f.rows()[0]).toMatchObject({
        sequence: 1,
        cardReply: { questionId: 'next', mutationId: nextMutation },
      });
      expect(f.store.writeCardReply(context, receipt.cardReply.mutationId, () => null)?.id).toBe(
        'next'
      );

      const get = f.ops.find((op) => op.name === 'neo.question.get')!;
      const read = async (questionId: string) =>
        get.resultSchema.parse(await get.execute(get.inputSchema.parse({ questionId }), owner));
      expect(await read('first')).toMatchObject({
        ok: true,
        question: {
          replacedBy: 'next',
          options: null,
          multiple: false,
          yesLabel: 'Run the check',
          noLabel: 'Skip the check',
        },
      });
      expect(await read('next')).toMatchObject({
        ok: true,
        question: {
          replacedBy: null,
          options: ['Check', 'Skip'],
          optionDetails: { Check: 'Smoke test' },
          multiple: true,
        },
      });
    } finally {
      f.db.close();
    }
  });

  test('#8442 choice response creates one typed notice without options or answered association', async () => {
    const f = setup();
    try {
      const result = await f.ask({ replyTo: [human1] });
      expect(result.ok).toBe(true);
      const [row] = f.rows();
      expect(f.rows()).toHaveLength(1);
      expect(row.cardReply).toEqual({
        sourceMessageIds: [human1],
        askId: 'ask',
        questionId: result.question.id,
        mutationId: result.question.id,
      });
      expect(row.shortText).toContain('我给你回了 · 查看问题');
      expect(row.fullText).not.toContain('Keep');
      expect(row.replyTo).toBeUndefined();
      expect(result.question.state).toBe('open');
      const retry = await f.ask({ replyTo: [human1] });
      expect(retry.question.id).toBe(result.question.id);
      expect(f.rows()).toHaveLength(1);
      expect(new NeoPublicationRepository(f.db).list(conversationId)).toEqual(f.rows());
    } finally {
      f.db.close();
    }
  });
  test('replacements coalesce, old retries do not rewind, later human replies get a row', async () => {
    const f = setup();
    try {
      const first = await f.ask({ replyTo: [human1] });
      const replacementInput = {
        replyTo: [human1],
        replaces: first.question.id,
        text: 'Revised sign-off',
      };
      const second = await f.ask(replacementInput);
      expect(second.ok).toBe(true);
      expect(f.rows()).toHaveLength(1);
      expect(f.rows()[0].cardReply?.questionId).toBe(second.question.id);
      expect(f.rows()[0].sequence).toBe(1);
      expect((await f.ask(replacementInput)).question.id).toBe(second.question.id);
      await f.ask({ replyTo: [human1] });
      expect(f.rows()[0].cardReply?.questionId).toBe(second.question.id);
      await f.ask({
        replyTo: [human2],
        text: 'A later human reply?',
        replaces: second.question.id,
      });
      expect(f.rows()).toHaveLength(2);
      const { sequence: _sequence, createdAt: _createdAt, ...row } = f.rows()[0];
      const manual = f.publications.append({
        ...row,
        publicationId: crypto.randomUUID(),
        shortText: 'Manual same association',
        fullText: 'Manual same association',
        replyTo: [human1],
      });
      expect(manual.accepted).toBe(true);
      expect(f.rows()).toHaveLength(2);
      expect(f.rows()[0].shortText).toBe('Manual same association');
      expect(f.rows()[0].replyTo).toBeUndefined();
    } finally {
      f.db.close();
    }
  });
  test('coalesced publications retain each revision session without rewinding on retry', async () => {
    const f = setup();
    try {
      await f.ask({ replyTo: [human1] });
      const { sequence: _sequence, createdAt: _createdAt, ...row } = f.rows()[0];
      const first = { ...row, publicationId: crypto.randomUUID(), session: 'worker-one' };
      expect(f.publications.append(first)).toMatchObject({ accepted: true });
      expect(
        f.publications.append({
          ...first,
          publicationId: crypto.randomUUID(),
          session: 'worker-two',
        })
      ).toMatchObject({ accepted: true });
      expect(f.rows()[0].session).toBe('worker-two');
      expect(f.rows()[0].revisions).toContainEqual(
        expect.objectContaining({ session: 'worker-one' })
      );
      expect(f.publications.append(first)).toMatchObject({
        accepted: true,
        created: false,
        publication: { session: 'worker-two' },
      });
    } finally {
      f.db.close();
    }
  });
  test('recorded consumed input works without replyTo, background and rejected writes do not notify', async () => {
    const f = setup();
    try {
      const background = await f.ask({ text: 'Unrelated background question?' });
      expect(f.rows()).toHaveLength(0);
      const stale = await f.ask({
        replyTo: [crypto.randomUUID()],
        replaces: background.question.id,
      });
      expect(f.rows()).toHaveLength(0);
      f.store.retireQuestion(stale.question, 'next case', null, 2);
      await f.ask({}, { ...owner, consumedInputId: human1 });
      expect(f.rows()).toHaveLength(1);
      const question = f.store.getQuestion(f.rows()[0].cardReply!.questionId)!;
      f.store.answerQuestion(question, ['Keep'], 'button', 4);
      expect(f.rows()).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  test('the question records the human message it answers, and replacements keep or retarget it', async () => {
    const f = setup();
    try {
      const consumed = await f.ask({}, { ...owner, consumedInputId: human1 });
      expect(f.store.getQuestion(consumed.question.id)?.replyTo).toEqual([human1]);
      const kept = await f.ask({ replaces: consumed.question.id, text: 'Revised sign-off?' });
      expect(f.store.getQuestion(kept.question.id)?.replyTo).toEqual([human1]);
      const moved = await f.ask({
        replyTo: [human2],
        replaces: kept.question.id,
        text: 'A later human reply?',
      });
      expect(f.store.getQuestion(moved.question.id)?.replyTo).toEqual([human2]);
      const rejected = await f.ask({
        replyTo: [crypto.randomUUID()],
        replaces: moved.question.id,
        text: 'Another revision?',
      });
      expect(f.store.getQuestion(rejected.question.id)?.replyTo).toEqual([human2]);
      const background = await f.ask({ text: 'Unrelated background question?' });
      expect(f.store.getQuestion(background.question.id)?.replyTo).toBeUndefined();
    } finally {
      f.db.close();
    }
  });

  test('overlapping reconnect retries reserve one mutation and one replacement', async () => {
    const f = setup();
    try {
      const requests = { replyTo: [human1] };
      const [a, b] = await Promise.all([f.ask(requests), f.ask(requests)]);
      expect(a.ok && b.ok).toBe(true);
      expect(a.question.id).toBe(b.question.id);
      const replacement = { ...requests, replaces: a.question.id, text: 'Concurrent revision' };
      const [c, d] = await Promise.all([f.ask(replacement), f.ask(replacement)]);
      expect(c.ok && d.ok).toBe(true);
      expect(c.question.id).toBe(d.question.id);
      expect(f.rows()).toHaveLength(1);
      expect(f.store.listQuestions('ask')).toHaveLength(2);
    } finally {
      f.db.close();
    }
  });

  test.each([
    ['system', 'zh-CN', '我给你回了 · 查看问题'],
    ['system', 'en-US', 'I replied · View question'],
    ['en', 'zh-CN', 'I replied · View question'],
    ['zh-Hans', 'en-US', '我给你回了 · 查看问题'],
    [undefined, 'zh-CN', '我给你回了 · 查看问题'],
    [undefined, 'en-US', 'I replied · View question'],
  ] as const)('notice language %s on host %s', (language, host, expected) => {
    const f = setup();
    const options = Intl.DateTimeFormat().resolvedOptions();
    const locale = spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      ...options,
      locale: host,
    });
    try {
      const id = crypto.randomUUID();
      f.store.writeCardReply({ conversationId, sourceMessageIds: [human1], language }, id, () =>
        f.store.askQuestion(
          id,
          'ask',
          {
            text: 'Choose a path?',
            kind: 'reply',
            options: null,
            multiple: false,
            noLabel: null,
            yesLabel: null,
          },
          1
        )
      );
      expect(f.rows()[0].shortText).toBe(`${expected} · Choose a path?`);
      expect(f.rows()[0].fullText).toBe(f.rows()[0].shortText);
    } finally {
      locale.mockRestore();
      f.db.close();
    }
  });

  test('publication failure rolls the question mutation back', async () => {
    const f = setup();
    try {
      f.db.exec(
        "CREATE TRIGGER reject_notice BEFORE INSERT ON neo_publications BEGIN SELECT RAISE(ABORT,'synthetic rejection'); END"
      );
      await expect(f.ask({ replyTo: [human1] })).rejects.toThrow('synthetic rejection');
      expect(f.store.listQuestions('ask')).toHaveLength(0);
      expect(f.rows()).toHaveLength(0);
    } finally {
      f.db.close();
    }
  });
});
