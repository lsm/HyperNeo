import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { Logger } from '../logger.ts';
import type { NeoPack, NeoTodoCheckResult } from './pack-contract.ts';
import type { NeoTodoPatch } from '../../storage/repositories/neo-ask-todo-repository.ts';

type Gate<T> = { value: T } | { reason: { ok: false; reason: string } };

export function sameNeoTodoCheck(expected: NeoTodo, current: NeoTodo | null): boolean {
  return !!current && JSON.stringify(expected.check) === JSON.stringify(current.check);
}

export function neoTodoDoneUsesOutcomeCheck(todo: NeoTodo): boolean {
  return !!todo.check || (!todo.plan && typeof todo.named?.requestFrom !== 'string');
}

export async function readNeoTodoCompletion(
  packs: readonly NeoPack[],
  todo: NeoTodo
): Promise<NeoTodoCheckResult | null> {
  const rule = todo.check ? packs.find((pack) => pack.id === todo.check?.pack)?.todos : null;
  return rule ? rule.check(todo) : null;
}

export function requireNeoTodoMayFinish<T extends { todo: NeoTodo; patch?: NeoTodoPatch }>(
  plan: T,
  result: NeoTodoCheckResult | null
): Gate<T> {
  if (plan.patch?.state !== 'done') return { value: plan };
  if (result?.done && !result.failed)
    return { value: { ...plan, patch: { ...plan.patch, reason: null } } };
  const check = plan.todo.check;
  return {
    value: {
      ...plan,
      patch: {
        ...plan.patch,
        state: 'blocked',
        finishedAt: null,
        blockedBy: 'check',
        blockedReason: result?.failed
          ? `check_failed: ${result.failed}`
          : `check_unmet: ${check ? `"${plan.todo.doneWhen ?? `${check.pack}.${check.kind}`}"` : 'outcome'} has not passed.`,
        nextAction: 'It finishes when its check passes; fix a wrong check with neo.todo.edit.',
      },
    },
  };
}

const log = new Logger('neo-todo-completion');

export const NEO_TODO_CHECK_ALREADY_MET =
  'check_already_met: this check already passes, so the todo would close without its work. Name the outcome this work produces, such as the pull request it will open, not one that is already done.';

export async function readNeoTodoDraftCheck(
  packs: readonly NeoPack[],
  draft: Pick<NeoTodo, 'check' | 'askId'> & { id?: string }
): Promise<NeoTodoCheckResult | null> {
  const rule = draft.check ? packs.find((pack) => pack.id === draft.check?.pack)?.todos : null;
  if (!rule) return null;
  const probe = { id: crypto.randomUUID(), ...draft } as NeoTodo;
  return Promise.resolve()
    .then(() => rule.check(probe, { readOnly: true }))
    .catch((error) => {
      log.warn(
        'Draft check read failed; check_already_met not applied',
        { pack: draft.check?.pack, kind: draft.check?.kind },
        error
      );
      return null;
    });
}

export function requireNeoTodoCheckUnmet<T>(
  draft: T,
  held: NeoTodoCheckResult | null,
  startedAt: number | null = null
): Gate<T> {
  return startedAt === null && held?.done && !held.failed
    ? { reason: { ok: false, reason: NEO_TODO_CHECK_ALREADY_MET } }
    : { value: draft };
}
