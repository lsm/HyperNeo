import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';

type Row = Pick<NeoTodo, 'id' | 'state' | 'dependsOn' | 'breakdown'> & { plan?: boolean };

const firstLive = (todos: readonly Row[]) => todos.find((todo) => todo.state !== 'removed');

export function neoSourcePlanRefusal(
  ask: Pick<NeoAsk, 'sourcePlan'>,
  todos: readonly Row[]
): string | null {
  if (!ask.sourcePlan) return null;
  const plan = firstLive(todos);
  const live = todos.filter((todo) => todo.state !== 'removed' && todo !== plan);
  return !plan ||
    (plan.plan &&
      live.every((todo) => todo.breakdown?.planId === plan.id || todo.dependsOn?.includes(plan.id)))
    ? null
    : `plan_todo_missing: this ask carries out the source plan ${ask.sourcePlan}. Its first todo must be a plan (plan: true), and every other todo must list that plan's id in after.`;
}

export function neoSourcePlanAfter(todos: readonly Row[]): string[] {
  const plan = firstLive(todos);
  return plan?.plan ? [plan.id] : [];
}
