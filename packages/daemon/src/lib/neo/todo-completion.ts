import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { describeLeftovers, type WorkerFolder } from '../drivers/worker-folder-status.ts';
import { Logger } from '../logger.ts';
import type { NeoPack, NeoTodoCheckResult } from './pack-contract.ts';
import type { NeoTodoPatch } from '../../storage/repositories/neo-ask-todo-repository.ts';

type Gate<T> = { value: T } | { reason: { ok: false; reason: string } };

export function sameNeoTodoCheck(expected: NeoTodo, current: NeoTodo | null): boolean {
  return !!current && JSON.stringify(expected.check) === JSON.stringify(current.check);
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

export type NeoWorkerFolder = WorkerFolder | { state: 'unreadable'; error: string };

const WORKTREE_DIRTY = 'worktree_dirty: ';
export const NEO_CLEAN_FOLDER_STEPS =
  'Commit and push what belongs in the work. Delete scratch files, build output and dependencies installed in the folder. Ask Neo about anything you cannot decide (report with kind question).';

export function requireWorkerFolderClean(
  plan: { todo: NeoTodo; patch: NeoTodoPatch },
  folder: NeoWorkerFolder | null
): NeoTodoPatch {
  const { todo, patch } = plan;
  if (!folder || patch.state !== 'done' || todo.state === 'done') return patch;
  if (folder.state !== 'leftovers' && folder.state !== 'unreadable') return patch;
  return {
    ...patch,
    state: 'blocked',
    finishedAt: null,
    blockedBy: 'worktree',
    blockedReason:
      folder.state === 'leftovers'
        ? `${WORKTREE_DIRTY}${describeLeftovers(folder)}`
        : `worktree_unreadable: ${folder.error}`,
    nextAction: 'It finishes when its worker leaves the folder clean.',
  };
}

const hasLeftovers = (todo: NeoTodo) =>
  todo.blockedBy === 'worktree' && !!todo.blockedReason?.startsWith(WORKTREE_DIRTY);

export function neoLeftoversMessage(before: NeoTodo, after: NeoTodo): string | undefined {
  if (!hasLeftovers(after) || hasLeftovers(before)) return undefined;
  const files = after.blockedReason!.slice(WORKTREE_DIRTY.length);
  return `Todo "${after.title}" is not done yet: your folder still has ${files}\n${NEO_CLEAN_FOLDER_STEPS} The daemon finishes the todo by itself once nothing is uncommitted, untracked or ignored.`;
}

export function planWorktreeRecheck(
  todo: NeoTodo,
  folder: NeoWorkerFolder | null,
  now: number
): NeoTodoPatch | null {
  const plan = { todo, patch: { state: 'done' as const, finishedAt: now } };
  if (!todo.check) return plan.patch;
  if (requireWorkerFolderClean(plan, folder).state !== 'done') return null;
  const unmet = requireNeoTodoMayFinish(plan, null);
  return 'value' in unmet ? unmet.value.patch : null;
}

const log = new Logger('neo-todo-completion');

export const NEO_TODO_CHECK_ALREADY_MET =
  'check_already_met: this check already passes, so the todo would close without its work. Name the outcome this work produces, such as the pull request it will open, or a check pinned to the exact head or item it will produce (see the installed pack checks), not one that is already done.';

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
