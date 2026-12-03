import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { DriverHealth } from '@hyperneo/shared/types/settings';

export type LimitedTodoStep =
  | { kind: 'wait'; until: number; reason: string }
  | { kind: 'resume' }
  | { kind: 'none' };

export function planLimitedTodo(
  todo: Pick<NeoTodo, 'state' | 'blockedBy' | 'wait'>,
  health: DriverHealth | undefined,
  now: number,
  workerIdle: boolean
): LimitedTodoStep {
  const until = health?.limitedUntil;
  const limited = until !== undefined && until > now;
  const wait = todo.blockedBy === 'waiting' ? todo.wait : undefined;
  if (wait?.driverLimit) {
    if (!limited) return { kind: 'resume' };
    return until > (wait.reviewAt ?? 0) ? { kind: 'wait', until, reason: health!.reason } : NONE;
  }
  return todo.state === 'doing' && workerIdle && limited
    ? { kind: 'wait', until, reason: health!.reason }
    : NONE;
}

const NONE: LimitedTodoStep = { kind: 'none' };
