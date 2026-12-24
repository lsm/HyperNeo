import type { NeoPack } from '../pack-contract.ts';
import { CODING_CHANGE_CHECKS, CODING_WORK_KINDS } from './coding/stage-lines.ts';
import { codingMergeCardPolicy } from './coding/merge-card.ts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { parsePrUrl } from '../../github/parse-pr-url.ts';
import { CodingPrLedgerRepository } from './coding/pr-ledger.ts';
import { coreTodoPolicy } from '../core-todo-checks.ts';
import type { Database } from '../../../storage/sqlite-compat.ts';
import type { NeoTodoPolicy } from '../todo-operations.ts';
import { NeoRepository } from '../../../storage/repositories/neo-repository.ts';
import { createCodingMatterKey } from './coding/ask-prs.ts';
import { createCodingTodoPolicy, CodingTodoPrRepository } from './coding/todo-prs.ts';

export function neoTodoPolicies(
  db: Database
): readonly (NeoTodoPolicy & Pick<NeoPack, 'cardPolicy' | 'workKinds' | 'changeChecks'>)[] {
  const tracking = new CodingTodoPrRepository(db);
  return [
    { id: 'core', todos: coreTodoPolicy },
    {
      id: 'coding',
      workKinds: CODING_WORK_KINDS,
      changeChecks: CODING_CHANGE_CHECKS,
      todos: createCodingTodoPolicy(tracking),
      cardPolicy: (request) => codingMergeCardPolicy(tracking, request),
      matterKey: () => createCodingMatterKey((id) => new NeoRepository(db).allRepositories(id)),
    },
  ];
}

export function neoBreakdownHead(db: Database, todo: NeoTodo): string | null {
  if (todo.check?.pack !== 'coding') return null;
  const urls = new CodingTodoPrRepository(db).planUrls(todo);
  const pr = urls.length === 1 && parsePrUrl(urls[0]);
  if (!pr) return null;
  const ledger = new CodingPrLedgerRepository(db);
  const repo = ledger.canonicalRepo(`${pr.owner}/${pr.repo}`).toLowerCase();
  const row = ledger
    .list()
    .find((row) => row.repo.toLowerCase() === repo && row.number === +pr.number);
  return ledger.mergedHead(urls[0]) ?? (row?.state === 'closed' ? null : (row?.head ?? null));
}
