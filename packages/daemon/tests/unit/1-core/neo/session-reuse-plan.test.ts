import { describe, expect, test } from 'bun:test';
import {
  planSessionReuse,
  shouldOpenReuseQuestion,
} from '../../../../src/lib/neo/session-reuse.ts';
import type { SessionReuseFacts } from '../../../../src/storage/repositories/neo-matter-input-worker.ts';

const facts = (saved: boolean): SessionReuseFacts => ({
  matterId: 'matter-1',
  projectId: 'proj-1',
  scope: { kind: 'project', key: 'proj-1' },
  saved,
  mode: 'per_ask',
  sameMatter: ['w1', 'w2'],
});

describe('planSessionReuse', () => {
  test('no facts starts one session per step without a question', () => {
    expect(planSessionReuse(null)).toEqual({ policy: { mode: 'per_todo', sameMatter: [] } });
  });

  test('saved facts use their mode and same-matter workers without a question', () => {
    expect(planSessionReuse(facts(true))).toEqual({
      policy: { mode: 'per_ask', sameMatter: ['w1', 'w2'] },
    });
  });

  test('unsaved facts use the default mode and ask the scoped question', () => {
    const plan = planSessionReuse(facts(false));
    expect(plan.policy).toEqual({ mode: 'per_ask', sameMatter: ['w1', 'w2'] });
    expect(plan.ask?.prefix).toBe('core.sessionReuse:project:proj-1:');
    expect(plan.ask?.requestId.startsWith('core.sessionReuse:project:proj-1:')).toBe(true);
  });
});

describe('shouldOpenReuseQuestion', () => {
  test('opens when no question exists or the last one retired', () => {
    expect(shouldOpenReuseQuestion(null)).toBe(true);
    expect(shouldOpenReuseQuestion(undefined)).toBe(true);
    expect(shouldOpenReuseQuestion('retired')).toBe(true);
  });

  test('does not open while a question is open', () => {
    expect(shouldOpenReuseQuestion('open')).toBe(false);
  });
});
