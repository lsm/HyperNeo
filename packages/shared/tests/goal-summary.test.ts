import { describe, expect, it } from 'vitest';
import { summarizeGoal } from '../src/goal-summary.ts';

const goal = { status: 'active', revision: 2 } as const;
const step = {
  id: 'idle',
  status: 'open',
  title: 'Evaluate',
  working: false,
  note: 'Need data',
} as const;
const question = { id: 'q', askedAt: 5, answeredAt: null, cardId: 'replacement' };
const measure = { observed: '5.6%', verdict: 'near', from: [4] } as const;
const round = {
  id: 'r',
  observedRevision: 1,
  endedAt: 8,
  measure,
  waitUntil: 20,
  note: 'Metrics update tomorrow',
};
const facts = {
  goal,
  place: 'wait',
  rounds: [round],
  questions: [],
  actionableCardIds: new Set(['replacement', 'later']),
  steps: [],
  now: 10,
} as const;

describe('summarizeGoal', () => {
  it.each([
    ['archived', 'stopped'],
    ['completed', 'completed'],
    ['paused', 'paused'],
  ] as const)('keeps %s ahead of outstanding questions', (status, kind) => {
    expect(
      summarizeGoal({
        ...facts,
        goal: { ...goal, status },
        place: 'human',
        questions: [question],
      }).next
    ).toEqual({ kind });
  });

  it('points at the oldest answerable card and counts only other live answers', () => {
    const questions = [
      { ...question, id: 'new', askedAt: 7, cardId: 'later' },
      { ...question, id: 'missing', askedAt: 1, cardId: null },
      { ...question, id: 'answered', askedAt: 2, answeredAt: 3 },
      { ...question, id: 'closed', askedAt: 4, cardId: 'closed' },
      question,
    ];
    expect(summarizeGoal({ ...facts, place: 'human', questions }).next).toEqual({
      kind: 'needs_answer',
      questionId: 'q',
      cardId: 'replacement',
      remaining: 1,
    });
  });

  it('does not send the person to a missing or retired card', () => {
    expect(
      summarizeGoal({
        ...facts,
        place: 'human',
        questions: [question],
        actionableCardIds: new Set(),
      }).next
    ).toEqual({ kind: 'recovering' });
  });

  it('names running work even when an idle step comes first', () => {
    const running = { ...step, id: 'run', title: 'Train', working: true };
    const steps = [
      step,
      { ...running, id: 'old', status: 'settled' as const },
      running,
      { ...running, id: 'other' },
    ];
    expect(summarizeGoal({ ...facts, steps }).next).toEqual({
      kind: 'working',
      title: 'Train',
      stepId: 'run',
      count: 2,
    });
  });

  it('shows the open step holding the goal after the deadline', () => {
    expect(summarizeGoal({ ...facts, steps: [step], now: 20 }).next).toEqual({
      kind: 'waiting_step',
      stepId: 'idle',
      title: 'Evaluate',
      note: 'Need data',
    });
  });

  it('shows the current deadline without reviving earlier waits', () => {
    expect(summarizeGoal(facts).next).toEqual({
      kind: 'waiting_time',
      until: 20,
      note: round.note,
    });
    expect(summarizeGoal({ ...facts, now: 20 }).next.kind).toBe('unscheduled');
    expect(
      summarizeGoal({
        ...facts,
        rounds: [{ ...round, waitUntil: null }, round],
      }).next.kind
    ).toBe('unscheduled');
  });

  it.each([
    ['think', 'queued'],
    ['thinking', 'thinking'],
    [null, 'unscheduled'],
  ] as const)('respects placement %s over previous waits', (place, kind) => {
    expect(summarizeGoal({ ...facts, place }).next).toEqual({ kind });
  });

  it('keeps the final reading after completion advances the goal revision', () => {
    const result = summarizeGoal({
      ...facts,
      goal: { status: 'completed', revision: round.observedRevision + 1 },
      place: null,
      rounds: [{ ...round, waitUntil: null, measure: { ...measure, verdict: 'met' } }],
    });
    expect(result.reading?.verdict).toBe('met');
  });

  it('shows the latest reading for this revision during the next round', () => {
    const rounds = [
      { ...round, id: 'next', observedRevision: 2, measure: null, endedAt: null },
      round,
      { ...round, id: 'older' },
    ];
    expect(summarizeGoal({ ...facts, place: 'thinking', rounds }).reading).toEqual({
      ...measure,
      roundId: 'r',
      endedAt: 8,
    });
    expect(summarizeGoal({ ...facts, goal: { ...goal, revision: 3 } }).reading).toBeNull();
    expect(summarizeGoal({ ...facts, rounds: [] }).reading).toBeNull();
  });
});
