import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Job, JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import type { GoalSink, GoalSinkReceipt, GoalStepSubmit } from '../goals/goal-steps.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import type { OperationCaller } from '../operations/registry.ts';
import type { NeoTodoAddTarget } from './driver-work.ts';

export const NEO_GOAL_STEP_REPORT = 'neo.goal.step.report';

type Invoke = (name: string, input: unknown, caller: OperationCaller) => Promise<OperationOutcome>;
type Settings = { askId: string; sessionId: string; target: NeoTodoAddTarget };
type Reads = { invoke: Invoke; todos: (askId: string) => Promise<readonly NeoTodo[]> };
type Report = {
  stepId: string;
  revision: number;
  working: boolean;
  note: string;
  outcome?: 'done' | 'failed' | 'dropped';
  handoff?: string;
};

const caller = (sessionId?: string): OperationCaller => ({
  source: 'internal',
  role: 'neo',
  ...(sessionId ? { sessionId } : {}),
});

export function neoGoalStepId(todo: Pick<NeoTodo, 'check'> | null): string | null {
  const check = todo?.check;
  return check?.pack === 'core' &&
    check.kind === 'goal_step' &&
    typeof check.params.stepId === 'string'
    ? check.params.stepId
    : null;
}

export const neoGoalStepInstruction = (step: GoalStepSubmit) =>
  [
    `This todo is a step of a goal. First read goal.step.brief {stepId: "${step.stepId}"}: it says where the goal stands now. If the step no longer fits, stop and say why.`,
    '',
    step.instruction,
    '',
    'End with your handoff: what was done, the evidence, what changed, what was learned, and what to do next.',
  ].join('\n');

function settledAs(todo: NeoTodo): Report['outcome'] | null {
  if (todo.state === 'done') return 'done';
  if (todo.state === 'removed') return 'dropped';
  return todo.state === 'blocked' && todo.blockedBy === 'failure' ? 'failed' : null;
}

const todoHandoff = (todo: NeoTodo) =>
  [
    `The todo ended ${todo.state}${todo.blockedBy ? ` (${todo.blockedBy})` : ''}.`,
    ...[todo.reason, todo.blockedReason, todo.report, todo.evidence].filter(
      (line): line is string => !!line?.trim()
    ),
  ].join('\n');

export function planNeoGoalStepReport(
  before: NeoTodo | null,
  after: NeoTodo,
  revision: number
): Report | null {
  const stepId = neoGoalStepId(after);
  if (!stepId) return null;
  const status = (todo: NeoTodo) => {
    const outcome = settledAs(todo);
    return { outcome, working: !outcome && (todo.state === 'todo' || todo.state === 'doing') };
  };
  const now = status(after);
  if (before) {
    const was = status(before);
    if (was.outcome === now.outcome && was.working === now.working) return null;
  }
  if (now.outcome)
    return {
      stepId,
      revision,
      working: false,
      note: '',
      outcome: now.outcome,
      handoff: todoHandoff(after),
    };
  return {
    stepId,
    revision,
    working: now.working,
    note: now.working
      ? after.state === 'doing'
        ? 'running'
        : 'queued'
      : (after.blockedReason ?? `${after.state}${after.blockedBy ? `: ${after.blockedBy}` : ''}`),
  };
}

export function queueNeoGoalStepReport(
  jobs: JobQueueRepository,
  before: NeoTodo | null,
  after: NeoTodo,
  revision: number
): void {
  const report = planNeoGoalStepReport(before, after, revision);
  if (report) jobs.enqueue({ queue: NEO_GOAL_STEP_REPORT, payload: report, maxRetries: 5 });
}

export async function runNeoGoalStepReport(job: Job, invoke: Invoke) {
  const { stepId, revision, working, note, outcome: settled, handoff } = job.payload as Report;
  const report = {
    stepId,
    revision,
    working,
    note,
    ...(settled ? { outcome: settled, handoff } : {}),
  };
  const outcome = await invoke('goal.step.report', report, caller());
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  return outcome.value as Record<string, unknown>;
}

type Submit = (step: GoalStepSubmit) => Promise<GoalSinkReceipt>;

/** @public */
export function createNeoTodoSink(settings: Settings, reads: Reads): GoalSink {
  const submit = (superpipe({})('neo.goal.step.submit') as PipelineAPI)
    .input(['step'])
    .pipe(
      async (step: GoalStepSubmit) => {
        const taken = (await reads.todos(settings.askId)).find(
          (todo) => neoGoalStepId(todo) === step.stepId
        );
        return taken ? { reason: { ref: taken.id } } : { value: step };
      },
      'step',
      'result:receipt'
    )
    .pipe(
      (step: GoalStepSubmit) =>
        reads.invoke(
          'neo.todo.add',
          {
            askId: settings.askId,
            title: step.title,
            check: {
              pack: 'core',
              kind: 'goal_step',
              params: { stepId: step.stepId, doneWhen: step.doneWhen },
            },
            instruction: neoGoalStepInstruction(step),
            target: settings.target,
            after: [],
          },
          caller(settings.sessionId)
        ),
      'receipt',
      'added'
    )
    .pipe(
      (added: OperationOutcome): GoalSinkReceipt => {
        if (added.kind !== 'completed') {
          if (added.code === 'execution_failed') throw new Error(added.message);
          return { reason: added.message };
        }
        const result = added.value as { ok: boolean; reason?: string; todo?: { id: string } };
        if (result.ok && result.todo) return { ref: result.todo.id };
        const reason = result.reason ?? 'neo.todo.add added no todo.';
        return reason.startsWith('ask_not_accepted') ? { held: reason } : { reason };
      },
      'added',
      'receipt'
    )
    .endAsync('receipt') as Submit;
  return { id: 'neo.todo', submit };
}
