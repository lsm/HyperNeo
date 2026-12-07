import type { NeoPlanCheck, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoTodoJudgement, NeoTodoPack } from './pack-contract.ts';
import type { WorkRef } from '../drivers/types.ts';

export const NEO_PLAN_SIGNOFF = 'plan-signoff';

type PlanFacts = {
  todo: NeoTodo;
  plan: boolean;
  steps: readonly NeoTodo[];
  cards: readonly NeoQuestion[];
};

export function livePlanSteps(todoId: string, todos: readonly NeoTodo[]): NeoTodo[] {
  return todos.filter((step) => step.state !== 'removed' && step.dependsOn?.includes(todoId));
}

export function neoRecordedPlanFacts(
  todo: NeoTodo,
  todos: readonly NeoTodo[],
  cards: readonly NeoQuestion[]
): PlanFacts {
  return {
    todo,
    plan: !(todo.planCheck && 'legacy' in todo.planCheck) && todo.plan === true,
    steps: livePlanSteps(todo.id, todos),
    cards: cards.filter((card) => card.todoId === todo.id && card.state === 'answered'),
  };
}

export function neoAskPlanGap(
  askId: string,
  family: readonly NeoTodo[]
): { todo: NeoTodo; reason: string } | null {
  const todos = family.filter((todo) => todo.askId === askId);
  for (const todo of todos) {
    if (todo.state !== 'done') continue;
    const facts = neoRecordedPlanFacts(todo, family, []);
    const reason = neoPlanRefusal(facts.plan ? facts : neoRecordedPlanFacts(todo, todos, []));
    if (reason) return { todo, reason };
  }
  return null;
}

export function samePlanSteps(ids: readonly string[], steps: readonly NeoTodo[]): boolean {
  const supplied = new Set(ids);
  return ids.length === steps.length && steps.every((step) => supplied.has(step.id));
}

export type PlanCheckScope = {
  delivery: { todoId: string; model: string | null; stepIds: string[] } | null;
  todo: { projectId: string | null } | null;
  doer: { ref: WorkRef; model?: string | null } | null;
};

type PlanCheckFacts = PlanCheckScope & {
  sender: string;
  ref: WorkRef;
  stepIds: string[];
  anotherModelUsable: boolean;
};

type PlanCheckWrite = { todoId: string; check: Exclude<NeoPlanCheck, { legacy: true }> };
export type PlanCheckRefusal = {
  kind: 'rejected';
  reason:
    | 'no_check_delivery'
    | 'todo_gone'
    | 'checker_model_unknown'
    | 'doer_model_unknown'
    | `steps_differ: expected ${string}`
    | 'checker_is_doer'
    | 'same_model_as_doer'
    | 'steps_changed';
};

export function decidePlanCheck({
  delivery,
  todo,
  doer,
  sender,
  ref,
  stepIds,
  anotherModelUsable,
}: PlanCheckFacts): { value: PlanCheckWrite } | { reason: PlanCheckRefusal } {
  const refuse = (reason: PlanCheckRefusal['reason']) => ({
    reason: { kind: 'rejected' as const, reason },
  });
  if (!delivery) return refuse('no_check_delivery');
  if (!todo) return refuse('todo_gone');
  const { model, stepIds: expected } = delivery;
  if (!model) return refuse('checker_model_unknown');
  if (doer && !doer.model) return refuse('doer_model_unknown');
  const supplied = new Set(stepIds);
  if (
    stepIds.length !== expected.length ||
    supplied.size !== expected.length ||
    !expected.every((id) => supplied.has(id))
  )
    return refuse(`steps_differ: expected ${expected.join(', ')}`);
  if (
    doer &&
    doer.ref.adapter === ref.adapter &&
    doer.ref.id === ref.id &&
    doer.ref.daemon === ref.daemon
  )
    return refuse('checker_is_doer');
  if (anotherModelUsable && model === doer?.model) return refuse('same_model_as_doer');
  return {
    value: {
      todoId: delivery.todoId,
      check: { session: sender, model, stepIds, anotherModelUsable },
    },
  };
}

function currentPlanCheck(todo: NeoTodo, steps: readonly NeoTodo[]): boolean {
  const check = todo.planCheck;
  return !!check && !('legacy' in check) && samePlanSteps(check.stepIds, steps);
}

const LIVE_PLAN_GAPS = {
  plan_steps_missing: 'Add the plan steps as dependent todos.',
  plan_check_missing:
    'Check the current plan steps with work.start checkPlan:true, then ask for sign-off with neo.question.ask signoff:true.',
  plan_signoff_missing: 'Ask the human to sign off on the current steps.',
} as const;

export type NeoLivePlanGap = keyof typeof LIVE_PLAN_GAPS;

function neoLivePlanGap(
  { todo, steps, cards }: PlanFacts,
  through: 'steps' | 'check' | 'signoff' = 'signoff'
): NeoLivePlanGap | null {
  if (!steps.length) return todo.deliveryScope === 'design' ? null : 'plan_steps_missing';
  if (through === 'steps') return null;
  if (!currentPlanCheck(todo, steps)) return 'plan_check_missing';
  if (through === 'check') return null;
  const signed = cards.some((card) => {
    const picked = [card.answer].flat();
    return (
      card.cause === NEO_PLAN_SIGNOFF &&
      card.kind === 'choice' &&
      card.options?.length === 1 &&
      card.answeredBy !== null &&
      picked.length === 1 &&
      picked[0] === card.options[0] &&
      samePlanSteps(card.todos, steps)
    );
  });
  return signed ? null : 'plan_signoff_missing';
}

export function neoPlanRefusal(
  facts: PlanFacts,
  through: 'steps' | 'check' | 'signoff' = 'signoff'
): string | null {
  const { todo, plan, steps } = facts;
  if (!plan) {
    if (steps.length || !todo.producesFollowUp || todo.state !== 'done') return null;
    return `follow_up_missing: todo "${todo.title}" (${todo.id}) produces follow-up work and no todo follows it. Add each follow-up with neo.todo.add after:["${todo.id}"] (unstarted is fine) before settling done, or settle dropped.`;
  }
  if (todo.state === 'done') {
    if (steps.length || todo.deliveryScope === 'design') return null;
    return `successor_missing: plan "${todo.title}" (${todo.id}) is implementation-scoped and no step follows it. Add the next step with neo.todo.add after:["${todo.id}"] (unstarted is fine) before settling done. If the design may be the whole outcome, ask the human with neo.question.ask designScope:true todoId:"${todo.id}"; their press makes it design-only. Otherwise settle dropped.`;
  }
  const gap = neoLivePlanGap(facts, through);
  return gap ? `${gap}: ${LIVE_PLAN_GAPS[gap]}` : null;
}

export function neoPlanAttention(
  todo: NeoTodo,
  todos: readonly NeoTodo[],
  cards: readonly NeoQuestion[]
): NeoLivePlanGap | 'signoff_open' | null {
  const facts = neoRecordedPlanFacts(todo, todos, cards);
  if (!facts.plan) return null;
  const gap = neoLivePlanGap(facts);
  if (
    gap === 'plan_signoff_missing' &&
    cards.some(
      (card) =>
        card.todoId === todo.id &&
        card.cause === NEO_PLAN_SIGNOFF &&
        card.state === 'open' &&
        samePlanSteps(card.todos, facts.steps)
    )
  )
    return 'signoff_open';
  return gap;
}

export function neoPlanCompletion(facts: PlanFacts | null, judgement: NeoTodoJudgement) {
  if (
    facts?.plan &&
    !facts.steps.length &&
    judgement.state === 'done' &&
    judgement.completesStandalonePlan
  )
    return {};
  return facts ? { reason: neoPlanRefusal(facts) } : {};
}

type PlanFactPacks = readonly { todos?: Pick<NeoTodoPack, 'planFacts'> }[];

export async function neoPackPlanFacts(
  todo: NeoTodo,
  steps: readonly NeoTodo[],
  packs: PlanFactPacks
): Promise<string[]> {
  const facts = await Promise.all(packs.map((pack) => pack.todos?.planFacts?.(todo, steps)));
  return facts.filter((fact): fact is string => !!fact);
}

/** @public */
export function neoPlanCheckBrief(
  todo: NeoTodo,
  steps: readonly NeoTodo[],
  notes: string,
  facts: readonly string[]
): string {
  const plan = {
    title: todo.title,
    instruction: todo.instruction,
    doneWhen: todo.doneWhen,
    artifacts: todo.artifacts ?? [],
    evidence: todo.evidence,
    steps: steps.map(({ id, title, instruction }) => ({ id, title, instruction })),
  };
  return [
    'Check whether the recorded steps cover the recorded plan. Review its evidence and artifacts.',
    'Fail if any step’s done condition can pass before that step’s work is done, for example a check on the first of several PRs.',
    'Report to Neo using message.send with check: { verdict: "pass" or "fail", stepIds: the IDs below }.',
    'From Bash use hyperneo send <neo> --check pass|fail --steps <id,id,…> "verdict and evidence". In a desktop worker use report with kind "done", text and the same check object.',
    'Send questions and remaining work separately. A refused plan check rejects the whole report.',
    'If the plan-check receipt is refused and you cannot fix it by resending, report the reason with --kind blocked in the CLI or kind "blocked" in desktop report.',
    JSON.stringify(plan, null, 2),
    ...facts,
    'Notes from Neo:',
    notes,
  ].join('\n\n');
}
