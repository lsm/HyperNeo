import {
  isNeoCardWait,
  type NeoTodo,
  type NeoTodoEntry,
  type NeoTodoPriority,
} from '@hyperneo/shared/types/neo-ask';
import type { OperationName } from '@hyperneo/shared/types/operation-names';
import { t } from '../lib/i18n/index.ts';

export type NeoTodoControl =
  | { kind: 'done' }
  | { kind: 'cancel' }
  | { kind: 'hold' }
  | { kind: 'resume' }
  | { kind: 'priority'; priority: NeoTodoPriority };

export const NEO_TODO_PRIORITIES: readonly NeoTodoPriority[] = ['urgent', 'high', 'normal', 'low'];

export const neoTodoControllable = (todo: Pick<NeoTodo, 'state'>) =>
  ['todo', 'doing', 'blocked'].includes(todo.state);

export const neoTodoHoldable = (
  todo: Pick<NeoTodoEntry, 'state' | 'blockedBy' | 'startedAt' | 'statusCodes' | 'wait'>
) =>
  !todo.statusCodes?.some((code) => code.code === 'todo.held') &&
  (isNeoCardWait(todo) || todo.state === (todo.startedAt === null ? 'todo' : 'doing'));

export const neoTodoResumable = (todo: Pick<NeoTodo, 'state' | 'blockedBy'>) =>
  todo.state === 'blocked' && todo.blockedBy === 'held';

export function neoTodoControlCall(
  todo: Pick<NeoTodo, 'id'>,
  control: NeoTodoControl
): { name: OperationName; input: Record<string, string | null> } {
  const todoId = todo.id;
  if (control.kind === 'done')
    return { name: 'neo.todo.done', input: { todoId, reason: 'The human marked it done.' } };
  if (control.kind === 'cancel')
    return { name: 'neo.todo.remove', input: { todoId, reason: 'The human cancelled it.' } };
  if (control.kind === 'hold')
    return { name: 'neo.todo.hold', input: { todoId, reason: t('todo.pausedReason') } };
  if (control.kind === 'resume') return { name: 'neo.todo.hold', input: { todoId, reason: null } };
  return { name: 'neo.todo.edit', input: { todoId, priority: control.priority } };
}
