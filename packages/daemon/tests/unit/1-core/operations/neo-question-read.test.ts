import { describe, expect, test } from 'bun:test';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import { readNeoQuestion } from '../../../../src/lib/neo/question-operations.ts';

const hidden = {
  askId: 'ask',
  cause: null,
  todos: ['t1'],
  recommended: 'Apply',
  createdAt: 9,
};

const always = {
  id: 'q',
  text: 'Apply it?',
  kind: 'choice',
  state: 'open',
  replacedBy: null,
  options: ['Apply'],
  multiple: false,
  yesLabel: null,
  noLabel: null,
  answer: null,
  answeredBy: null,
  answeredAt: null,
  retiredReason: null,
  confirm: null,
  document: null,
};

const optional = {
  optionDetails: { Apply: 'Writes the change' },
  answerProvenance: {
    words: 'yes',
    via: 'chat',
    viaName: 'Chat',
    where: 'here',
    when: 'now',
    at: 1,
  },
  artifacts: [],
  sourceSession: { adapter: 'hyperneo', id: 's1' },
  retireWhen: { pack: 'core', kind: 'evidence' },
  replyTo: ['m1'],
  todoId: 't1',
  heldAt: 5,
  discardAction: true,
};

const read = (fields: object) =>
  readNeoQuestion({ ...hidden, ...fields } as unknown as NeoQuestion, []);

describe('readNeoQuestion fields', () => {
  test('returns exactly the public fields a card holds', () => {
    expect<unknown>(read({ ...always, ...optional })).toStrictEqual({
      ok: true,
      question: { ...always, ...optional },
      answeredByHuman: false,
      resolvedByAgent: false,
    });
  });

  test.each([undefined, null])('leaves optional fields out when they are %s', (empty) => {
    const blanks = Object.fromEntries(Object.keys(optional).map((key) => [key, empty]));
    expect<unknown>(read({ ...always, ...blanks })).toStrictEqual({
      ok: true,
      question: always,
      answeredByHuman: false,
      resolvedByAgent: false,
    });
  });

  test('says the human answered an answered card', () => {
    expect<unknown>(read({ ...always, state: 'answered' })).toMatchObject({
      answeredByHuman: true,
    });
  });

  test('refuses a missing question', () => {
    expect(readNeoQuestion(null, [])).toStrictEqual({
      ok: false,
      reason: 'not_found: no such question.',
    });
  });
});
