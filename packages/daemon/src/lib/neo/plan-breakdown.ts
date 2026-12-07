import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { neoDerivedId } from './derived-id.ts';
import { livePlanSteps } from './todo-follow-up.ts';

export const breakdownId = (planId: string, revision: string) =>
  neoDerivedId(JSON.stringify(['plan-breakdown', planId, revision]));
export const BREAKDOWN_OBSOLETE = 'Design is no longer ready at this revision.';

export function needsPlanBreakdown(todo: NeoTodo, family: readonly NeoTodo[]) {
  return (
    !!todo.plan &&
    todo.approvedAt !== null &&
    todo.deliveryScope !== 'design' &&
    !['done', 'removed'].includes(todo.state) &&
    todo.blockedBy !== 'failure' &&
    !livePlanSteps(todo.id, family).length
  );
}
