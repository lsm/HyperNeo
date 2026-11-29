import { describe, expect, test } from 'bun:test';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { neoHumanQueue } from '../../../../src/lib/neo/human-queue.ts';
import {
  type NeoStepFacts,
  type NeoStepOwner,
  nextStepOwner,
} from '../../../../src/lib/neo/attention/owner.ts';

const todo = (id: string, state: NeoTodo['state'] = 'todo', askId = 'ask-a') => ({
  id,
  askId,
  title: `Todo ${id}`,
  state,
  named: null,
});
const card = (
  id: string,
  todos: string[],
  extra: Partial<Pick<NeoQuestion, 'state' | 'heldAt' | 'askId' | 'createdAt'>> = {}
) => ({
  id,
  askId: 'ask-a',
  text: `Card ${id}?`,
  todos,
  state: 'open' as const,
  createdAt: 0,
  ...extra,
});
const none = new Map<string, NeoStepOwner>();

describe('neoHumanQueue', () => {
  test('running work with no card is in progress, saying whose step it is', () => {
    const queue = neoHumanQueue({
      questions: [],
      todos: [todo('t1', 'doing')],
      owners: new Map([['t1', { owner: 'worker' }]]),
    });
    expect(queue.items).toEqual([
      { askId: 'ask-a', todoId: 't1', title: 'Todo t1', owner: 'worker' },
    ]);
  });

  test.each([
    ['worker', 'running', null, 'working', undefined],
    ['worker', 'queued', null, 'waiting', 'daemon'],
    ['pack', 'idle', null, 'waiting', 'pack'],
    ['prerequisite', undefined, null, 'waiting', 'earlier_step'],
    ['daemon', undefined, 'held', 'waiting', 'daemon'],
    ['daemon', undefined, 'ready', 'waiting', 'daemon'],
    ['neo', 'idle', null, 'waiting', 'neo'],
    ['human', undefined, null, 'you', undefined],
  ] as const)(
    'shows %s with worker %s and queue state %s',
    (owner, status, start, step, waitingOn) => {
      const ownership =
        owner === 'neo' ? { owner, reason: 'idle_worker' as const, since: 0 } : { owner };
      const facts: Pick<NeoStepFacts, 'worker' | 'start'> = {
        start,
        worker: status ? { status, since: 0 } : null,
      };
      const queue = neoHumanQueue({
        questions: [],
        todos: [todo('step', 'doing')],
        owners: new Map([['step', { ...ownership, ...facts }]]),
      });
      expect(queue.items[0]).toMatchObject({ owner, step, ...(waitingOn ? { waitingOn } : {}) });
      if (!waitingOn) expect(queue.items[0]).not.toHaveProperty('waitingOn');
    }
  );

  test('a human hold is held; a wait sits under Waiting with its reason', () => {
    const paused = (id: string, blockedBy: 'held' | 'waiting') => ({
      ...todo(id, 'blocked'),
      blockedBy,
      blockedReason: 'Wait for the deploy.',
    });
    const todos = [paused('aside', 'held'), paused('deploy', 'waiting')];
    const queue = neoHumanQueue({
      questions: [],
      todos,
      owners: new Map(todos.map((row) => [row.id, { owner: 'nobody' as const }])),
    });
    expect(queue.items.map((item) => ('todoId' in item ? item : null))).toMatchObject([
      { todoId: 'aside', step: 'held' },
      { todoId: 'deploy', step: 'waiting', waitingOn: 'condition', reason: 'Wait for the deploy.' },
    ]);
    expect(queue.items[0]).not.toHaveProperty('reason');
    expect(queue.counts).toEqual({ 'ask-a': { you: 0, working: 0, waiting: 1, held: 1 } });
  });

  test('a pack wait shows the pack status line; other steps never ask for it', () => {
    const asked: string[] = [];
    const queue = neoHumanQueue({
      questions: [],
      todos: [todo('pr', 'doing'), todo('quiet', 'doing'), todo('run', 'doing')],
      owners: new Map<string, NeoStepOwner>([
        ['pr', { owner: 'pack' }],
        ['quiet', { owner: 'pack' }],
        ['run', { owner: 'daemon' }],
      ]),
      packStatus: (id) => {
        asked.push(id);
        return id === 'pr' ? '#12 open, waiting on CI' : null;
      },
    });
    expect(queue.items).toMatchObject([
      { todoId: 'pr', waitingOn: 'pack', reason: '#12 open, waiting on CI' },
      { todoId: 'quiet', waitingOn: 'pack' },
      { todoId: 'run', waitingOn: 'daemon' },
    ]);
    expect(queue.items[1]).not.toHaveProperty('reason');
    expect(asked).toEqual(['pr', 'quiet']);
  });

  test('a finished todo is not listed, with or without an answered card', () => {
    const queue = neoHumanQueue({
      questions: [card('q1', ['t1'], { state: 'answered' })],
      todos: [todo('t1', 'done'), todo('t2', 'removed')],
      owners: none,
    });
    expect(queue).toEqual({ items: [], counts: {} });
  });

  test('a card covering two todos is one item, and those todos are listed only under it', () => {
    const queue = neoHumanQueue({
      questions: [card('q1', ['t1', 't2'])],
      todos: [todo('t1', 'blocked'), todo('t2')],
      owners: none,
    });
    expect(queue.items).toEqual([
      {
        step: 'you',
        askId: 'ask-a',
        questionId: 'q1',
        text: 'Card q1?',
        todos: [
          { id: 't1', title: 'Todo t1' },
          { id: 't2', title: 'Todo t2' },
        ],
      },
    ]);
  });

  test('two open cards on one todo are two items, the todo under both', () => {
    const queue = neoHumanQueue({
      questions: [card('q1', ['t1']), card('q2', ['t1'])],
      todos: [todo('t1', 'blocked')],
      owners: none,
    });
    expect(queue.items).toMatchObject([
      { step: 'you', questionId: 'q1', todos: [{ id: 't1' }] },
      { step: 'you', questionId: 'q2', todos: [{ id: 't1' }] },
    ]);
    expect(queue.items).toHaveLength(2);
  });

  test('unanswered cards come first, newest card first, held cards after them', () => {
    const queue = neoHumanQueue({
      questions: [
        card('stale', [], { askId: 'old-ask', createdAt: 10 }),
        card('held', [], { askId: 'new-ask', createdAt: 40, heldAt: 41 }),
        card('fresh', [], { askId: 'old-ask', createdAt: 30 }),
        card('middle', [], { askId: 'new-ask', createdAt: 20 }),
      ],
      todos: [todo('t1', 'doing')],
      owners: none,
    });
    expect(
      queue.items.map((item) => ('questionId' in item ? item.questionId : item.todoId))
    ).toEqual(['fresh', 'middle', 'stale', 'held', 't1']);
  });

  test('an ask-level card is one item about the whole ask', () => {
    const queue = neoHumanQueue({ questions: [card('q1', [])], todos: [], owners: none });
    expect(queue.items).toEqual([
      { step: 'you', askId: 'ask-a', questionId: 'q1', text: 'Card q1?', todos: [] },
    ]);
  });

  test('an uncovered blocked todo is in progress with the owner nextStepOwner gives', () => {
    const blocked = { ...todo('t1', 'blocked'), blockedBy: 'question' as const };
    const owner = nextStepOwner({
      todo: { ...blocked, createdAt: 1, approvedAt: 1, startedAt: 2, finishedAt: null },
      covered: false,
      held: false,
      prerequisites: [],
      answerPending: false,
      cardClosedAt: 3,
      failedAt: null,
      worker: null,
      packWaiting: false,
      start: null,
      now: 4,
    });
    const queue = neoHumanQueue({
      questions: [card('q1', ['t1'], { state: 'answered' })],
      todos: [blocked],
      owners: new Map([['t1', owner]]),
    });
    expect(queue.items).toEqual([
      {
        askId: 'ask-a',
        todoId: 't1',
        title: 'Todo t1',
        owner: 'neo',
        step: 'waiting',
        waitingOn: 'neo',
      },
    ]);
  });

  test('a held card is listed as held and still covers its todo', () => {
    const queue = neoHumanQueue({
      questions: [card('q1', ['t1'], { heldAt: 5 })],
      todos: [todo('t1', 'blocked')],
      owners: none,
    });
    expect(queue.items).toMatchObject([{ step: 'held', questionId: 'q1' }]);
    expect(queue.items).toHaveLength(1);
  });

  test('an open worker request todo is not in the human queue', () => {
    const request = { ...todo('t1', 'doing'), named: { requestFrom: 'session-w' } };
    const queue = neoHumanQueue({
      questions: [],
      todos: [request],
      owners: none,
    });
    expect(queue).toEqual({ items: [], counts: {} });
  });

  test('counts are a state by ask table', () => {
    const queue = neoHumanQueue({
      questions: [
        card('q1', ['t1']),
        card('q2', [], { heldAt: 5 }),
        card('q3', ['t3'], { askId: 'ask-b' }),
      ],
      todos: [todo('t1', 'blocked'), todo('t2', 'doing'), todo('t3', 'blocked', 'ask-b')],
      owners: none,
    });
    expect(queue.counts).toEqual({
      'ask-a': { you: 1, working: 0, waiting: 0, held: 1 },
      'ask-b': { you: 1, working: 0, waiting: 0, held: 0 },
    });
  });
});
