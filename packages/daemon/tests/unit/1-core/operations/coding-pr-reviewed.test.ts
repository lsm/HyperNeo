import { describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import {
  CodingTodoPrRepository,
  codingTodoCheckRefusal,
  codingTodoDoneWhen,
  createCodingTodoPack,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import type { CodingStageFact } from '../../../../src/lib/neo/packs/coding/stage-facts.ts';

const url = 'https://github.com/synthetic/project/pull/9';
const head = 'c'.repeat(40);
const check = (params: Record<string, unknown>) => ({
  pack: 'coding',
  kind: 'pr_reviewed',
  params,
});
const fact = (patch: Partial<CodingStageFact> = {}): CodingStageFact => ({
  url,
  head,
  stage: 'review',
  actor: { kind: 'agent', id: 'w1', model: 'gpt-5.5-sol', harness: 'codex' },
  verdict: 'pass',
  acceptanceContract: 'contract',
  evidence: ['reviewed'],
  ...patch,
});

function run(todoCheck: ReturnType<typeof check>, facts: CodingStageFact[]) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const pack = createCodingTodoPack(
    new CodingTodoPrRepository(db),
    async () => [],
    undefined,
    undefined,
    undefined,
    async () => facts
  );
  pack.schema(db);
  return pack
    .check({ id: 't', askId: 'a', check: todoCheck } as never, { readOnly: true })
    .finally(() => db.close());
}

describe('coding pr_reviewed', () => {
  test('is met by a recorded review on the exact head, by the named provider', async () => {
    expect(await run(check({ url, head, by: 'Codex' }), [fact()])).toMatchObject({ done: true });
    expect(await run(check({ url, head }), [fact({ verdict: 'fail' })])).toMatchObject({
      done: true,
    });
  });

  test('stays unmet for another head, provider, stage or an inconclusive verdict', async () => {
    const unmet = { done: false, evidence: null };
    expect(await run(check({ url, head, by: 'claude' }), [fact()])).toEqual(unmet);
    expect(await run(check({ url, head: 'd'.repeat(40) }), [fact()])).toEqual(unmet);
    expect(await run(check({ url, head }), [fact({ stage: 'qa' })])).toEqual(unmet);
    expect(await run(check({ url, head }), [fact({ verdict: 'inconclusive' })])).toEqual(unmet);
    expect(await run(check({ url, head }), [])).toEqual(unmet);
  });

  test('refuses bad params, names the check, and describes a valid one', () => {
    const refusal = (params: Record<string, unknown>) =>
      codingTodoCheckRefusal({ check: check(params), instruction: null });
    expect(refusal({ url, head })).toBeNull();
    expect(refusal({ url, head: 'abc' })).toStartWith('pr_reviewed_invalid:');
    expect(refusal({ url: 'https://example.com', head })).toStartWith('pr_reviewed_invalid:');
    expect(codingTodoDoneWhen(check({ url, head, by: 'codex' }))).toContain(head);
  });
});
