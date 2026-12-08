import type { NeoAsk, NeoPlanSubject, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  NEO_TURN_OVERDUE,
  neoAskTurnOverdueCause,
  neoTurnOverdueCause,
  planNeoDaemonCardPrune,
} from './daemon-cards.ts';
import {
  NEO_TODO_NOT_READY,
  NEO_TODO_PREREQUISITE_UNFINISHED,
  neoTodoCancelledDependencies,
  neoTodoDependenciesAfterApproval,
  neoTodoFinished,
  neoTodoReady,
} from './todo-dependencies.ts';
import {
  livePlanSteps,
  matchesPlanSubject,
  NEO_PLAN_SIGNOFF,
  neoAskPlanGap,
  samePlanSteps,
} from './todo-follow-up.ts';
import { NEO_REMOVED_PREREQUISITE } from './todo-removal.ts';

export const NEO_TODO_NOT_APPROVED = 'not_approved: the human has not approved this step.';

const NEO_TODO_QUESTION_OPEN =
  'question_open: an open question holds this step; the queue starts it after the answer.';

const neoTodoPrerequisitesOpen = (todo: NeoTodo, family: readonly NeoTodo[]) =>
  todo.startedAt === null
    ? !neoTodoReady(family, todo.id)
    : neoTodoDependenciesAfterApproval(family, todo.id).some(
        (id) => !neoTodoFinished(family.find((other) => other.id === id))
      );

export const neoTodoPrerequisiteRefusal = (todo: NeoTodo, family: readonly NeoTodo[]) =>
  neoTodoPrerequisitesOpen(todo, family) ? NEO_TODO_PREREQUISITE_UNFINISHED : null;

export function neoTodoWaitReason(
  todo: NeoTodo,
  family: readonly NeoTodo[],
  questions: readonly NeoQuestion[],
  trackerHold: string | null = null
): string | null {
  if (questions.some((question) => question.state === 'open' && question.todos.includes(todo.id)))
    return NEO_TODO_QUESTION_OPEN;
  if (todo.blockedBy === 'held') return 'todo_held: the human set this todo aside.';
  if (todo.blockedBy === 'waiting')
    return `todo_waiting: it waits until ${todo.blockedReason ?? 'its wait ends'}.`;
  if (neoTodoPrerequisitesOpen(todo, family)) return NEO_TODO_NOT_READY;
  return trackerHold;
}

export const neoTodoStartRefusal = (
  todo: NeoTodo,
  family: readonly NeoTodo[],
  questions: readonly NeoQuestion[],
  trackerHold: string | null = null
): string | null =>
  todo.approvedAt === null
    ? NEO_TODO_NOT_APPROVED
    : neoTodoWaitReason(todo, family, questions, trackerHold);

export const neoTodoCancellationPending = (todo: NeoTodo, family: readonly NeoTodo[]) =>
  todo.startedAt === null &&
  (todo.state === 'todo' ||
    (todo.state === 'blocked' && (todo.blockedBy === 'waiting' || todo.blockedBy === 'check'))) &&
  neoTodoCancelledDependencies(family, todo.id).length > 0;

export type NeoQuestionPrune =
  | { retire: string }
  | {
      retire?: undefined;
      kept: string[];
      text: string;
      state: NeoQuestion['state'];
      retiredReason: string | null;
    };

export function planNeoQuestionPrune(
  question: NeoQuestion,
  family: readonly NeoTodo[],
  subject?: NeoPlanSubject | null
): { value: NeoQuestionPrune } | { reason: 'unchanged' } {
  const active = family.some(
    (todo) =>
      todo.id === question.todoId && todo.askId === question.askId && todo.state !== 'removed'
  );
  if (question.todoId && !active) return { value: { retire: 'todo no longer active' } };
  if (
    question.cause === NEO_PLAN_SIGNOFF &&
    question.subject &&
    family.some(
      (todo) =>
        todo.id === question.todoId && (todo.state === 'done' || todo.blockedBy === 'failure')
    )
  )
    return { value: { retire: 'the plan ended' } };
  if (
    question.cause === NEO_PLAN_SIGNOFF &&
    question.todoId &&
    (!samePlanSteps(question.todos, livePlanSteps(question.todoId, family)) ||
      (question.subject && !matchesPlanSubject(question.subject, subject)))
  )
    return { value: { retire: 'plan steps changed' } };
  if (
    question.cause === NEO_REMOVED_PREREQUISITE &&
    !family.some(
      (todo) =>
        question.todos.includes(todo.id) &&
        todo.startedAt === null &&
        !['done', 'removed'].includes(todo.state)
    )
  )
    return { value: { retire: 'nothing left to decide' } };
  if (
    question.cause?.startsWith(NEO_TURN_OVERDUE) &&
    !family.some(
      (todo) =>
        question.cause === neoTurnOverdueCause(todo.id) && !['done', 'removed'].includes(todo.state)
    )
  )
    return { value: { retire: 'the step is finished' } };
  if (
    question.askId !== undefined &&
    question.cause === neoAskTurnOverdueCause(question.askId) &&
    family.some(
      (todo) => todo.askId === question.askId && ['todo', 'doing', 'blocked'].includes(todo.state)
    ) &&
    !neoAskPlanGap(question.askId, family)
  )
    return { value: { retire: 'the ask has a next todo' } };
  const daemonCard = planNeoDaemonCardPrune(question, family);
  if (daemonCard) return { value: daemonCard };
  return { reason: 'unchanged' };
}

export const neoTodosAwaitingNeoDecision = (
  family: readonly NeoTodo[],
  ask: NeoAsk | null,
  questions: readonly NeoQuestion[]
) =>
  family.filter(
    (todo) =>
      ask?.status === 'open' &&
      todo.askId === ask.id &&
      neoTodoCancellationPending(todo, family) &&
      !questions.some(
        (q) =>
          q.state === 'open' && q.cause === NEO_REMOVED_PREREQUISITE && q.todos.includes(todo.id)
      )
  );
