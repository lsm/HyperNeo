import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoTodoJudgement, NeoTodoPack } from './pack-contract.ts';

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

function currentPlanCheck(todo: NeoTodo, steps: readonly NeoTodo[]): boolean {
  const check = todo.planCheck;
  return !!check && !('legacy' in check) && samePlanSteps(check.stepIds, steps);
}

export function neoPlanRefusal(
  { todo, plan, steps, cards }: PlanFacts,
  through: 'steps' | 'check' | 'signoff' = 'signoff'
): string | null {
  if (!plan) {
    if (steps.length || !todo.producesFollowUp || todo.state !== 'done') return null;
    return `follow_up_missing: todo "${todo.title}" (${todo.id}) produces follow-up work and no todo follows it. Add each follow-up with neo.todo.add after:["${todo.id}"] (unstarted is fine) before settling done, or settle dropped.`;
  }
  if (!steps.length)
    return todo.state === 'done' && !todo.producesFollowUp
      ? null
      : 'plan_steps_missing: Add the plan steps as dependent todos.';
  if (through === 'steps' || todo.state === 'done') return null;
  if (!currentPlanCheck(todo, steps)) return 'plan_check_missing: Check the current plan steps.';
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
  return signed ? null : 'plan_signoff_missing: Ask the human to sign off on the current steps.';
}

export function neoPlanCompletion(facts: PlanFacts | null, judgement: NeoTodoJudgement) {
  if (
    facts?.plan &&
    !facts.steps.length &&
    judgement.state === 'done' &&
    judgement.completesStandalonePlan
  )
    return { producesFollowUp: false as const };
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
    JSON.stringify(plan, null, 2),
    ...facts,
    'Notes from Neo:',
    notes,
  ].join('\n\n');
}
