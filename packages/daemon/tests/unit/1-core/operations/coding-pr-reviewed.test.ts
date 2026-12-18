import { describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import {
  CodingTodoPrRepository,
  codingTodoCheckRefusal,
  codingTodoDoneWhen,
  createCodingTodoPack,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import {
  readCodingReviews,
  type CodingReview,
} from '../../../../src/lib/neo/packs/coding/pr-reviewed.ts';

const url = 'https://github.com/synthetic/project/pull/9';
const head = 'c'.repeat(40);
const check = (params: Record<string, unknown>) => ({
  pack: 'coding',
  kind: 'pr_reviewed',
  params,
});
const review = (patch: Partial<CodingReview> = {}): CodingReview => ({
  state: 'COMMENTED',
  commit_id: head,
  html_url: `${url}#pullrequestreview-1`,
  user: { login: 'codex-reviewer[bot]' },
  ...patch,
});

function run(todoCheck: ReturnType<typeof check>, reviews: CodingReview[] | null) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const pack = createCodingTodoPack(
    new CodingTodoPrRepository(db),
    async () => [],
    undefined,
    undefined,
    undefined,
    async () => reviews
  );
  pack.schema(db);
  return pack
    .check({ id: 't', askId: 'a', check: todoCheck } as never, { readOnly: true })
    .finally(() => db.close());
}

describe('coding pr_reviewed', () => {
  const unmet = { done: false, evidence: null };
  const params = { url, head, by: 'Codex-Reviewer' };

  test('is met by that login’s review on the exact head, whatever the decision', async () => {
    expect(await run(check(params), [review()])).toMatchObject({ done: true });
    expect(await run(check(params), [review({ state: 'CHANGES_REQUESTED' })])).toMatchObject({
      done: true,
    });
    expect(
      await run(check({ ...params, url: `${url}/` }), [
        review({ user: { login: 'other' } }),
        review(),
      ])
    ).toMatchObject({ done: true });
  });

  test('stays unmet for another head, login, state or a failed read', async () => {
    expect(await run(check(params), [review({ commit_id: 'd'.repeat(40) })])).toEqual(unmet);
    expect(await run(check(params), [review({ user: { login: 'claude-opus' } })])).toEqual(unmet);
    expect(await run(check(params), [review({ user: null })])).toEqual(unmet);
    expect(await run(check(params), [review({ state: 'PENDING' })])).toEqual(unmet);
    expect(await run(check(params), [review({ state: 'DISMISSED' })])).toEqual(unmet);
    expect(await run(check(params), [])).toEqual(unmet);
    expect(await run(check(params), null)).toEqual(unmet);
  });

  test('refuses bad params, names the check, and describes a valid one', () => {
    const refusal = (p: Record<string, unknown>) =>
      codingTodoCheckRefusal({ check: check(p), instruction: null });
    expect(refusal(params)).toBeNull();
    expect(refusal({ url, head })).toStartWith('pr_reviewed_invalid:');
    expect(refusal({ ...params, head: 'abc' })).toStartWith('pr_reviewed_invalid:');
    expect(refusal({ ...params, url: 'https://example.com' })).toStartWith('pr_reviewed_invalid:');
    expect(codingTodoDoneWhen(check(params))).toContain(head);
  });

  test('reads every page of the pull request reviews through gh', async () => {
    const calls: string[][] = [];
    const reviews = await readCodingReviews(check(params), async (args) => {
      calls.push(args);
      const page = (patch: Partial<CodingReview>) => [
        { ...review(patch), user: { login: 'codex-reviewer[bot]', type: 'Bot' } },
      ];
      return { ok: true, data: [page({}), page({ state: 'APPROVED' })] } as never;
    });
    expect(reviews).toHaveLength(2);
    expect(calls[0]).toContain('repos/synthetic/project/pulls/9/reviews');
    expect(
      await readCodingReviews(check(params), async () => ({ ok: false, error: 'x' }) as never)
    ).toBeNull();
    expect(await readCodingReviews(check({ url, head }))).toBeNull();
  });
});
