import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';
import { hasDependencyCycle } from '../work-queue/dependency-graph.ts';
import { neoDerivedId } from './derived-id.ts';
import type { NeoPack, NeoPlanReadiness } from './pack-contract.ts';
import { livePlanSteps } from './todo-follow-up.ts';

const text = z.string().trim().min(1);
export const PlanBreakdownSteps = z
  .array(
    z.strictObject({
      title: text,
      instruction: text,
      doneWhen: text,
      check: z.object({ pack: text, kind: text, params: z.record(z.string(), z.unknown()) }),
      after: z.array(z.number().int().nonnegative()).max(20),
    })
  )
  .min(1)
  .max(20);
export type PlanBreakdownSteps = z.infer<typeof PlanBreakdownSteps>;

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

export const breakdownPolicy = (todo: NeoTodo | null, packs: readonly NeoPack[]) =>
  packs.find(({ id }) => id === todo?.check?.pack)?.todos?.plan;

export function decidePlanBreakdown(ready: NeoPlanReadiness | null, jobs: readonly NeoTodo[]) {
  const revision = ready && 'ready' in ready ? ready.revision : null;
  const remove = jobs.filter((job) =>
    revision ? job.breakdown?.revision !== revision : !ready || 'terminal' in ready
  );
  return { remove, add: remove.length === jobs.length ? revision : null };
}

export function planBreakdownSteps(jobId: string, planId: string, steps: PlanBreakdownSteps) {
  const outside = ({ after }: PlanBreakdownSteps[number]) =>
    new Set(after).size !== after.length || after.some((index) => index >= steps.length);
  if (steps.some(outside)) return { reason: 'invalid_plan_step_dependencies' };
  const nodes = new Map(steps.map(({ after }, index) => [String(index), after.map(String)]));
  if (hasDependencyCycle(nodes)) return { reason: 'dependency_cycle' };
  const ids = [...nodes.keys()].map((index) => neoDerivedId(JSON.stringify([jobId, index])));
  return {
    value: steps.map(({ after, ...step }, index) => ({
      ...step,
      id: ids[index],
      named: null,
      dependsOn: [planId, ...after.map((dependency) => ids[dependency])],
    })),
  };
}
