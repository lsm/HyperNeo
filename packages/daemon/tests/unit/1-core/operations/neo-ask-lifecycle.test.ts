import { describe, expect, test } from 'bun:test';
import { decideNeoMatterLifecycle } from '../../../../src/lib/neo/matter-lifecycle.ts';

type Facts = Parameters<typeof decideNeoMatterLifecycle>[0];
type Scan = NonNullable<Parameters<typeof decideNeoMatterLifecycle>[1]>;
type Decision = ReturnType<typeof decideNeoMatterLifecycle>;

const openMatter: Facts = {
  todoStates: ['done'],
  openQuestionAdvisory: [],
  hasOpenChild: 0,
  sessionStatus: 'active',
  doneWhen: null,
  updatedAt: 100,
};
const scan: Scan = { before: 100, includeBlocked: false, kind: 'any' };

const ready: Decision = { settlementCandidate: true, stalled: true, finished: true };
const idle: Decision = { settlementCandidate: false, stalled: true, finished: false };
const held: Decision = { settlementCandidate: false, stalled: false, finished: false };

describe('decideNeoMatterLifecycle', () => {
  test.each<{
    name: string;
    facts?: Partial<Facts>;
    options?: Partial<Scan>;
    decision: Decision;
  }>([
    { name: 'finished work at the age cutoff', decision: ready },
    { name: 'no todos', facts: { todoStates: [] }, decision: idle },
    { name: 'waiting todo', facts: { todoStates: ['done', 'todo'] }, decision: held },
    { name: 'running todo', facts: { todoStates: ['done', 'doing'] }, decision: held },
    { name: 'blocked todo', facts: { todoStates: ['done', 'blocked'] }, decision: held },
    {
      name: 'blocked todo counted in the daily report',
      facts: { todoStates: ['done', 'blocked'] },
      options: { includeBlocked: true },
      decision: idle,
    },
    {
      name: 'removed work can settle without a finished turn-list entry',
      facts: { todoStates: ['removed'], updatedAt: 101 },
      options: { before: null, kind: 'finished' },
      decision: { settlementCandidate: true, stalled: false, finished: false },
    },
    { name: 'done and removed work', facts: { todoStates: ['done', 'removed'] }, decision: ready },
    {
      name: 'legacy failed todo does not make a matter finished',
      facts: { todoStates: ['done', 'failed'] },
      decision: { ...idle, settlementCandidate: true },
    },
    { name: 'advisory question', facts: { openQuestionAdvisory: [1] }, decision: ready },
    {
      name: 'blocking question alongside an advisory question',
      facts: { openQuestionAdvisory: [1, 0] },
      decision: { ...ready, settlementCandidate: false, stalled: false },
    },
    { name: 'open child makes a finished matter idle', facts: { hasOpenChild: 1 }, decision: idle },
    {
      name: 'open child prevents immediate wake',
      facts: { hasOpenChild: 1, updatedAt: 101 },
      decision: held,
    },
    {
      name: 'archived session prevents a stall only',
      facts: { sessionStatus: 'archived' },
      decision: { ...ready, stalled: false },
    },
    {
      name: 'missing session prevents a stall only',
      facts: { sessionStatus: null },
      decision: { ...ready, stalled: false },
    },
    {
      name: 'a matter with doneWhen is woken but never settled by itself',
      facts: { doneWhen: '100 users' },
      decision: { ...ready, settlementCandidate: false },
    },
    ...[[], ['removed']].map((todoStates) => ({
      name: `a new goal with ${todoStates.length ? 'only cancelled' : 'no'} steps starts its next round`,
      facts: { doneWhen: '100 users', todoStates, updatedAt: 101 },
      options: { before: null, kind: 'finished' as const },
      decision: { ...ready, settlementCandidate: false },
    })),
    {
      name: 'a goal with no steps stays off the slow idle reminder',
      facts: { doneWhen: '100 users', todoStates: [] },
      options: { kind: 'idle' },
      decision: { ...held, finished: true },
    },
    {
      name: 'a goal whose only step is blocked waits',
      facts: { doneWhen: '100 users', todoStates: ['blocked'] },
      options: { before: null, kind: 'finished' },
      decision: held,
    },
    { name: 'recent idle matter', facts: { todoStates: [], updatedAt: 101 }, decision: held },
    {
      name: 'recent finished work is eligible for the turn list',
      facts: { updatedAt: 101 },
      options: { before: null, kind: 'finished' },
      decision: ready,
    },
    {
      name: 'finished work stays off the idle scan',
      options: { kind: 'idle' },
      decision: { ...ready, stalled: false },
    },
    {
      name: 'daily report applies the age cutoff to finished work',
      facts: { updatedAt: 101 },
      decision: { ...ready, stalled: false },
    },
  ])('$name', ({ facts, options, decision }) => {
    expect(decideNeoMatterLifecycle({ ...openMatter, ...facts }, { ...scan, ...options })).toEqual(
      decision
    );
  });
});
