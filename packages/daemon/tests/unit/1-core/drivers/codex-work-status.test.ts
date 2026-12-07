import { describe, expect, test } from 'bun:test';
import {
  type CodexRolloutTurn,
  type CodexStatusDecision,
  admitCodexStatus,
  createCodexListing,
  decideCodexStatus,
  listedCodexStatus,
} from '../../../../src/lib/drivers/codex-work-status';
import type { CodexThreadFacts } from '../../../../src/lib/drivers/codex-live-requests';
import type { WorkDetail, WorkStatus } from '../../../../src/lib/drivers/types';

const detail = (status: WorkStatus, archived = false): WorkDetail => ({
  ref: { adapter: 'codex-desktop', id: 't1' },
  title: 'thread',
  place: { machine: 'laptop', folder: '/repo', name: 'repo' },
  status,
  lastActivityAt: 1,
  link: 'codex://threads/t1',
  ...(archived ? { archived: true } : {}),
});
const open = (turnId: string): CodexRolloutTurn => ({ state: 'open', turnId });
const facts = (over: Partial<CodexThreadFacts> = {}): CodexThreadFacts => ({
  terminal: new Set(),
  prompts: [],
  reconciling: false,
  ...over,
});
const settled = (waiting: boolean, turnId = 'T') => ({
  live: { active: true, waiting, turnId, settled: true },
});

const reported = (decision: CodexStatusDecision) =>
  'busy' in decision ? 'busy' : decision.outcome.ok && decision.outcome.value.status;
const described = (status: WorkStatus = 'running') => ({
  ok: true as const,
  value: detail(status),
});

describe('decideCodexStatus', () => {
  test.each([
    ['rule 1: unknown rollout, no live fact', { state: 'unknown' } as const, facts(), 'busy'],
    [
      'rule 1: unknown rollout, reconciliation pending',
      { state: 'unknown' } as const,
      facts({ ...settled(true), reconciling: true }),
      'busy',
    ],
    [
      'rule 1: unknown rollout, settled wait',
      { state: 'unknown' } as const,
      facts(settled(true)),
      'needs_you',
    ],
    [
      'rule 1: unknown rollout, settled run',
      { state: 'unknown' } as const,
      facts(settled(false)),
      'running',
    ],
    [
      'rule 1: unknown rollout, settled idle',
      { state: 'unknown' } as const,
      facts({ live: { active: false, waiting: false, settled: true } }),
      'done',
    ],
    [
      'rule 2: terminal turn',
      open('T'),
      facts({ terminal: new Set(['T']), ...settled(true) }),
      'done',
    ],
    ['rule 3: settled wait', open('T'), facts(settled(true)), 'needs_you'],
    ['rule 4: settled run', open('T'), facts(settled(false)), 'running'],
    ['rule 5: no live fact', open('T'), facts(), 'busy'],
    [
      'rule 5: unsettled edge',
      open('T'),
      facts({ live: { active: true, waiting: true, turnId: 'T', settled: false } }),
      'busy',
    ],
    [
      'rule 5: reconciliation pending',
      open('T'),
      facts({ ...settled(true), reconciling: true }),
      'busy',
    ],
    ['rule 5: wait for an older turn', open('T2'), facts(settled(true, 'T1')), 'busy'],
    ['closed rollout keeps the base', { state: 'closed' } as const, facts(), 'running'],
  ])('%s', (_name, rollout, threadFacts, expected) => {
    expect(reported(decideCodexStatus(described(), rollout, threadFacts, false))).toBe(expected);
  });

  test('rule 5 asks to reconcile the rollout turn', () => {
    expect(
      decideCodexStatus({ ok: true, value: detail('running') }, open('T'), facts(), false)
    ).toEqual({
      busy: { rolloutTurn: 'T' },
    });
  });

  test('compaction turns running or done into running after rules 1 to 5', () => {
    const closed = { state: 'closed' } as const;
    const ended = facts({ terminal: new Set(['T']) });
    expect(reported(decideCodexStatus(described('done'), closed, facts(), true))).toBe('running');
    expect(reported(decideCodexStatus(described(), open('T'), ended, true))).toBe('running');
    expect(reported(decideCodexStatus(described('failed'), closed, facts(), true))).toBe('failed');
    expect(reported(decideCodexStatus(described(), open('T'), facts(), true))).toBe('busy');
  });

  test('an archived thread keeps its stopped status', () => {
    const decision = decideCodexStatus(
      { ok: true, value: detail('stopped', true) },
      { state: 'unknown' },
      facts(),
      true
    );
    expect(decision).toMatchObject({ outcome: { ok: true, value: { status: 'stopped' } } });
  });
});

describe('waitingFor on a needs_you read', () => {
  const waitingFor = (threadFacts: CodexThreadFacts, rollout: CodexRolloutTurn = open('T')) => {
    const decision = decideCodexStatus(described(), rollout, threadFacts, false);
    return 'outcome' in decision && decision.outcome.ok
      ? decision.outcome.value.waitingFor
      : undefined;
  };

  test('shows the newest prompt for the turn, cut to 200 characters', () => {
    const command = `Approve command: ${'x'.repeat(300)}`;
    const prompts = [
      { turnId: 'T', text: 'older' },
      { turnId: 'T', text: command },
      { turnId: 'T0', text: 'other turn' },
    ];
    expect(waitingFor(facts({ ...settled(true), prompts }))).toBe(command.slice(0, 200));
    expect(waitingFor(facts({ ...settled(true), prompts }), { state: 'unknown' })).toBe(
      command.slice(0, 200)
    );
  });

  test('falls back to the generic text, and a running thread waits for nothing', () => {
    const prompts = [{ turnId: 'T0', text: 'other turn' }];
    expect(waitingFor(facts({ ...settled(true), prompts }))).toBe(
      'Codex is waiting for you in the app.'
    );
    expect(waitingFor(facts({ ...settled(false), prompts: [{ turnId: 'T', text: 'x' }] }))).toBe(
      undefined
    );
  });
});

describe('admitCodexStatus', () => {
  test('the gate returns busy only as a rejection', () => {
    expect(admitCodexStatus({ busy: {} })).toMatchObject({ reason: { ok: false, reason: 'busy' } });
    const outcome = { ok: true as const, value: detail('running') };
    expect(admitCodexStatus({ outcome })).toEqual({ value: outcome });
  });
});

describe('Codex listing', () => {
  test('reconciliation reads running before a settled wait', () => {
    expect(listedCodexStatus('done', facts({ ...settled(true), reconciling: true }))).toBe(
      'running'
    );
    expect(listedCodexStatus('done', facts(settled(true)))).toBe('needs_you');
    expect(listedCodexStatus('done', facts(settled(false)))).toBe('done');
    expect(listedCodexStatus('stopped', facts({ reconciling: true }))).toBe('stopped');
  });

  test('a changed report moves lastActivityAt past the last published value', () => {
    const listing = createCodexListing();
    expect(listing.publish('t1', 'done', 100)).toEqual({ status: 'done', lastActivityAt: 100 });
    expect(listing.publish('t1', 'running', 100)).toEqual({
      status: 'running',
      lastActivityAt: 101,
    });
    expect(listing.publish('t1', 'running', 100)).toEqual({
      status: 'running',
      lastActivityAt: 101,
    });
    expect(listing.publish('t1', 'needs_you', 100)).toEqual({
      status: 'needs_you',
      lastActivityAt: 102,
    });
    expect(listing.publish('t1', 'done', 500)).toEqual({ status: 'done', lastActivityAt: 500 });
  });
});
