import { describe, expect, test } from 'bun:test';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import {
  decideCardsAfterHumanMessage,
  quotesHumanWords,
  type HumanMessageRef,
  type OpenCardFact,
} from '../../../../src/lib/neo/stale-card-decision.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { pendingTodoCheck } from '../../helpers/todo-check-packs.ts';

const card = (id: string, askId: string | undefined, createdAt = 1): OpenCardFact => ({
  id,
  askId,
  text: `Question ${id}?`,
  createdAt,
});
const message = (over: Partial<HumanMessageRef> = {}): HumanMessageRef => ({
  id: 'm1',
  createdAt: 10,
  questionId: null,
  matterId: null,
  ...over,
});

describe('decideCardsAfterHumanMessage', () => {
  test('a direct question reference selects only that card', () => {
    const cards = [card('q1', 'a'), card('q2', 'a')];
    expect(
      decideCardsAfterHumanMessage(cards, [message({ questionId: 'q2', matterId: 'a' })])
    ).toEqual([{ cardId: 'q2', messageIds: ['m1'], question: 'Question q2?' }]);
  });

  test('a reference to an unknown or closed card selects nothing', () => {
    expect(
      decideCardsAfterHumanMessage(
        [card('q1', 'a')],
        [message({ questionId: 'gone', matterId: 'a' })]
      )
    ).toEqual([]);
  });

  test('the exact matter selects its cards in message order, and other matters stay out', () => {
    const cards = [card('q1', 'a'), card('q2', 'b')];
    const refs = [message({ id: 'm1', matterId: 'a' }), message({ id: 'm2', matterId: 'a' })];
    expect(decideCardsAfterHumanMessage(cards, refs)).toEqual([
      { cardId: 'q1', messageIds: ['m1', 'm2'], question: 'Question q1?' },
    ]);
  });

  test('an unbound message selects nothing, even for a card without a matter', () => {
    expect(
      decideCardsAfterHumanMessage([card('q1', 'a'), card('q2', undefined)], [message()])
    ).toEqual([]);
  });

  test('skips held cards and cards created after the message', () => {
    const cards = [{ ...card('q1', 'a'), heldAt: 5 }, card('q2', 'a', 11)];
    expect(decideCardsAfterHumanMessage(cards, [message({ matterId: 'a' })])).toEqual([]);
  });
});

describe('quotesHumanWords', () => {
  test.each([
    ['Human said “skip the call”, so no time is needed.', true],
    ['Human said "Skip   the CALL" so moot.', true],
    ['Human said “  ” so moot.', false],
    ['Human said “book a flight”.', false],
    ['No quote here: skip the call', false],
  ])('%s', (reason, ok) => {
    expect(quotesHumanWords(reason, 'Skip the call, send me a draft')).toBe(ok);
  });
});

const owner: OperationCaller = {
  source: 'mcp',
  sessionId: 'neo-a',
  role: 'neo',
  consumedInputIds: ['m1'],
};

function setup(human: Partial<NeoConversationAsk> = {}) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  for (const id of ['ask', 'other'])
    store.openMatter({
      id,
      projectId: null,
      sessionId: 'neo-a',
      originMessageId: `origin-${id}`,
      title: id,
      request: id,
      createdAt: 1,
    });
  const asked = (id: string, askId: string) =>
    store.askQuestion(
      id,
      askId,
      {
        text: `When should I call ${id}?`,
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        retireWhen: pendingTodoCheck,
      },
      1
    );
  const message: NeoConversationAsk = {
    conversationId: 'c',
    requestId: 'm1',
    askOrigin: { sessionId: 'neo-a', messageId: 'origin-ask' } as NeoConversationAsk['askOrigin'],
    content: 'Skip the call, send me a draft',
    sequence: 1,
    createdAt: new Date(10).toISOString(),
    ...human,
  };
  const ops = Object.fromEntries(
    createNeoQuestionOperations(
      store,
      async () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        input: async (_caller, id) => (id === 'm1' ? message : null),
        publication: () => null,
      }
    ).map((op) => [op.name, op])
  );
  const retire = (input: object, caller = owner) =>
    ops['neo.question.retire'].execute(ops['neo.question.retire'].inputSchema.parse(input), caller);
  return { db, store, asked, retire };
}

describe('neo.question.retire with messageId', () => {
  test('accepts a quote from a message bound to the card matter', async () => {
    const { db, asked, retire, store } = setup();
    try {
      asked('q1', 'ask');
      expect(
        await retire({
          questionId: 'q1',
          reason: 'The human said “skip the call”.',
          messageId: 'm1',
        })
      ).toMatchObject({ ok: true, question: { state: 'retired' } });
      expect(store.getQuestion('q1')?.retiredReason).toContain('skip the call');
    } finally {
      db.close();
    }
  });

  test.each([
    ['a different matter', 'other', 'The human said “skip the call”.', 'm1', 'message_mismatch'],
    ['a missing quote', 'ask', 'The human said to skip it.', 'm1', 'quote_missing'],
    ['a message not consumed this turn', 'ask', 'Said “skip the call”.', 'm9', 'unknown_message'],
  ])('refuses %s before writing', async (_name, cardMatter, reason, messageId, code) => {
    const { db, asked, retire, store } = setup();
    try {
      asked('q1', cardMatter);
      expect(await retire({ questionId: 'q1', reason, messageId })).toMatchObject({
        ok: false,
        reason: expect.stringContaining(`${code}:`),
      });
      expect(store.getQuestion('q1')?.state).toBe('open');
    } finally {
      db.close();
    }
  });

  test('refuses a message whose id was not consumed in this turn', async () => {
    const { db, asked, retire } = setup();
    try {
      asked('q1', 'ask');
      expect(
        await retire(
          { questionId: 'q1', reason: 'Said “skip the call”.', messageId: 'm1' },
          { ...owner, consumedInputIds: [] }
        )
      ).toMatchObject({ ok: false, reason: expect.stringContaining('unknown_message:') });
    } finally {
      db.close();
    }
  });

  test('an unbound message selects nothing', async () => {
    const { db, asked, retire } = setup({
      askOrigin: { sessionId: 'neo-a', messageId: 'unbound' } as NeoConversationAsk['askOrigin'],
    });
    try {
      asked('q1', 'ask');
      expect(
        await retire({ questionId: 'q1', reason: 'Said “skip the call”.', messageId: 'm1' })
      ).toMatchObject({ ok: false, reason: expect.stringContaining('message_mismatch:') });
    } finally {
      db.close();
    }
  });

  test('a retirement without messageId keeps its existing rules', async () => {
    const { db, asked, retire } = setup();
    try {
      asked('q1', 'other');
      expect(await retire({ questionId: 'q1', reason: 'Not needed' })).toMatchObject({
        ok: true,
        question: { state: 'retired' },
      });
    } finally {
      db.close();
    }
  });
});
