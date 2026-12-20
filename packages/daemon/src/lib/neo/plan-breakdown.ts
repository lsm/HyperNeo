import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';
import { hasDependencyCycle } from '../work-queue/dependency-graph.ts';
import { breakdownStepId, MAX_BREAKDOWN_STEPS, neoDerivedId } from './derived-id.ts';
import type { NeoPack, NeoPlanReadiness } from './pack-contract.ts';
import { livePlanSteps } from './todo-follow-up.ts';
import { NEO_AUTOMATIC_RETRIES } from './daemon-cards.ts';
import type { NeoDriverTargetCard } from '../../storage/repositories/neo-driver-session-rows.ts';

const text = z.string().trim().min(1);
export const PlanBreakdownSteps = z
  .array(
    z.strictObject({
      title: text,
      instruction: text,
      doneWhen: text,
      workKind: text,
      check: z.object({ pack: text, kind: text, params: z.record(z.string(), z.unknown()) }),
      after: z.array(z.number().int().nonnegative()).max(MAX_BREAKDOWN_STEPS),
    })
  )
  .min(1)
  .max(MAX_BREAKDOWN_STEPS);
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
  const remove = jobs.filter(
    (job) =>
      job.blockedBy !== 'worktree' &&
      (revision ? job.breakdown?.revision !== revision : !ready || 'terminal' in ready)
  );
  return {
    remove,
    add: remove.length === jobs.length ? revision : null,
    restart: jobs.filter(
      (job) =>
        revision && !remove.includes(job) && job.state === 'blocked' && job.blockedBy === 'failure'
    ),
  };
}
export type PlanBreakdownDecision = ReturnType<typeof decidePlanBreakdown>;

const BREAKDOWN_LINE_RESTARTS = 2;
type BreakdownLine = { provider: string; model: string; effort: string };

export function restartBreakdown(
  job: Pick<NeoTodo, 'state' | 'blockedBy'>,
  session: Pick<NeoDriverTargetCard, 'target' | 'ref' | 'retries' | 'startInterrupted'> | null,
  line: BreakdownLine
) {
  const target = session?.target;
  return (
    job.state === 'blocked' &&
    job.blockedBy === 'failure' &&
    !!session &&
    !session.ref &&
    !session.startInterrupted &&
    session.retries >= NEO_AUTOMATIC_RETRIES &&
    session.retries < NEO_AUTOMATIC_RETRIES + BREAKDOWN_LINE_RESTARTS &&
    target?.verb === 'start' &&
    (target.provider !== line.provider ||
      target.model !== line.model ||
      target.effort !== line.effort)
  );
}

export function planBreakdownSteps(jobId: string, planId: string, steps: PlanBreakdownSteps) {
  const outside = ({ after }: PlanBreakdownSteps[number]) =>
    new Set(after).size !== after.length || after.some((index) => index >= steps.length);
  if (steps.some(outside)) return { reason: 'invalid_plan_step_dependencies' };
  const nodes = new Map(steps.map(({ after }, index) => [String(index), after.map(String)]));
  if (hasDependencyCycle(nodes)) return { reason: 'dependency_cycle' };
  const ids = steps.map((_, index) => breakdownStepId(jobId, index));
  return {
    value: steps.map(({ after, workKind, ...step }, index) => ({
      ...step,
      id: ids[index],
      named: { workKind },
      dependsOn: [planId, ...after.map((dependency) => ids[dependency])],
    })),
  };
}
