import { describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createCodingPlanFacts } from '../../../../src/lib/neo/packs/coding/plan-facts.ts';
import type { LedgerQuotaRun } from '../../../../src/lib/neo/packs/coding/ledger-quota.ts';

const todo = (over: Partial<NeoTodo>): NeoTodo =>
  ({
    id: 'todo',
    askId: 'ask',
    title: 'Todo',
    doneWhen: 'Done',
    check: null,
    instruction: null,
    ...over,
  }) as NeoTodo;

const plan = todo({
  id: 'plan',
  title: 'Cache plan',
  artifacts: [
    {
      daemonId: 'd',
      artifactId: 'a',
      title: 'Epic https://github.com/example/project/issues/40',
      kind: 'markdown',
      byteLength: 1,
    },
  ],
});
const steps = [
  todo({
    id: 'step-a',
    title: 'Build the cache',
    check: { pack: 'coding', kind: 'pr_merged', params: {} },
    doneWhen: 'its first PR merged',
  }),
  todo({
    id: 'step-b',
    title: 'Wire the cache',
    check: { pack: 'coding', kind: 'issue_closed', params: { issue: 'example/project#42' } },
    doneWhen: 'example/project#42 completed',
  }),
];

describe('coding planFacts', () => {
  test('lists the linked epic’s child issues and each step’s check', async () => {
    const calls: string[][] = [];
    const run: LedgerQuotaRun = async (args) => {
      calls.push(args);
      return {
        ok: true,
        data: [
          {
            number: 41,
            title: 'Build the cache',
            state: 'closed',
            html_url: 'https://github.com/example/project/issues/41',
          },
          {
            number: 42,
            title: 'Wire the cache',
            state: 'open',
            html_url: 'https://github.com/example/project/issues/42',
          },
        ],
      };
    };
    const text = await createCodingPlanFacts(run)(plan, steps);
    expect(calls.map((args) => args.join(' '))).toEqual([
      'gh api repos/example/project/issues/40/sub_issues?per_page=100',
    ]);
    expect(text).toContain('example/project#40');
    expect(text).toContain('example/project#41 (closed) Build the cache');
    expect(text).toContain('example/project#42 (open) Wire the cache');
    expect(text).toContain(
      'Build the cache (step-a): coding.pr_merged; done when its first PR merged'
    );
    expect(text).toContain(
      'Wire the cache (step-b): coding.issue_closed {"issue":"example/project#42"}'
    );
  });

  test('says so when the epic cannot be read', async () => {
    const text = await createCodingPlanFacts(async () => ({ ok: false, error: 'HTTP 404' }))(
      plan,
      steps
    );
    expect(text).toContain('example/project#40');
    expect(text).toContain('could not be read: HTTP 404');
  });

  test('without an epic lists only the step checks and reads nothing', async () => {
    let reads = 0;
    const text = await createCodingPlanFacts(async () => {
      reads++;
      return { ok: true, data: [] };
    })({ ...plan, artifacts: [] }, steps);
    expect(reads).toBe(0);
    expect(text).not.toContain('epic');
    expect(text).toContain('Wire the cache (step-b)');
  });
});
