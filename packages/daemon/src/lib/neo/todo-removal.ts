import type {
  NeoQuestion,
  NeoQuestionAnswer,
  NeoStatusCode,
  NeoTodo,
} from '@hyperneo/shared/types/neo-ask';
import type { NeoTodoPatch } from '../../storage/repositories/neo-ask-todo-repository.ts';
import {
  NEO_PLAN_SIGNOFF,
  livePlanSteps,
  neoPlanRefusal,
  neoRecordedPlanFacts,
} from './todo-follow-up.ts';
import { neoStatusLine } from './status-codes.ts';
import {
  type NeoTodoEdge,
  neoTodoCancelledDependencies,
  neoTodoDependencyNodes,
  planNeoTodoDependencies,
} from './todo-dependencies.ts';

export const NEO_REMOVED_PREREQUISITE = 'removed_prerequisite';
export const NEO_REMOVED_PREREQUISITE_OPTIONS = ['Continue', 'Remove these'];
const OPTION_CODES = ['question.removedContinue', 'question.removedRemove'];

const REMOVED_EN = {
  'question.removedOneOne':
    '{removed} was removed. Continue {steps} without it, or remove this step too?',
  'question.removedOneMany':
    '{removed} was removed. Continue {steps} without it, or remove these steps too?',
  'question.removedManyOne':
    '{removed} were removed. Continue {steps} without them, or remove this step too?',
  'question.removedManyMany':
    '{removed} were removed. Continue {steps} without them, or remove these steps too?',
} as const;

type Row = NeoTodoEdge & Pick<NeoTodo, 'title'>;
type Write<T> = { todo: T; patch: NeoTodoPatch };

export function neoTodosAfterWrites(
  family: readonly NeoTodo[],
  writes: readonly Write<NeoTodo>[]
): NeoTodo[] {
  const patches = new Map(writes.map(({ todo, patch }) => [todo.id, patch]));
  return family.map((todo) => ({ ...todo, ...patches.get(todo.id) }));
}

export function neoPlanStepLoss(
  family: readonly NeoTodo[],
  writes: readonly Write<NeoTodo>[],
  cards: readonly NeoQuestion[]
): string | null {
  const after = neoTodosAfterWrites(family, writes);
  for (const todo of after) {
    if (todo.state === 'removed' || !todo.plan) continue;
    const facts = neoRecordedPlanFacts(todo, after, []);
    if (!facts.steps.length && livePlanSteps(todo.id, family).length) {
      if (
        (todo.state === 'done' || todo.blockedBy === 'failure') &&
        cards.some(
          (card) =>
            card.todoId === todo.id &&
            card.cause === NEO_PLAN_SIGNOFF &&
            card.state === 'answered' &&
            card.answeredBy === 'button'
        )
      )
        continue;
      const reason = neoPlanRefusal(facts, 'steps');
      if (reason) return reason;
    }
  }
  return null;
}

const live = (todo: Row) => !['done', 'removed'].includes(todo.state);

const prerequisites = (family: readonly Row[], id: string) =>
  neoTodoDependencyNodes(family).find((node) => node.id === id)?.dependsOn ?? [];

function replacement(family: readonly Row[], gone: Row, dependent: string): string[] {
  const seen = new Set<string>();
  let next = family.find((todo) => todo.id === gone.replacedBy);
  while (next?.state === 'removed' && !seen.has(next.id)) {
    seen.add(next.id);
    const id = next.replacedBy;
    next = family.find((todo) => todo.id === id);
  }
  return next &&
    next.state !== 'removed' &&
    typeof planNeoTodoDependencies(family, dependent, [next.id]) !== 'string'
    ? [next.id]
    : [];
}

const without = (family: readonly Row[], dependent: Row, gone: readonly Row[]) => [
  ...new Set(
    prerequisites(family, dependent.id).flatMap((id) => {
      const removed = gone.find((todo) => todo.id === id);
      return removed ? replacement(family, removed, dependent.id) : [id];
    })
  ),
];

function removeLine<T extends Row>(
  family: readonly T[],
  first: readonly T[],
  reason: string,
  now: number
): Write<T>[] {
  const writes: Write<T>[] = [];
  let current = [...family];
  const queue = [...first];
  for (let todo = queue.shift(); todo; todo = queue.shift()) {
    const gone = { ...todo, state: 'removed' as const, replacedBy: null };
    writes.push({ todo, patch: { state: 'removed', reason, finishedAt: now } });
    current = current.map((item) => (item.id === gone.id ? gone : item));
    for (const next of current.filter(
      (item) => live(item) && prerequisites(current, item.id).includes(gone.id)
    )) {
      if (next.startedAt === null) {
        if (!queue.some((item) => item.id === next.id)) queue.push(next);
        continue;
      }
      const dependsOn = without(current, next, [gone]);
      writes.push({ todo: next, patch: { dependsOn } });
      current = current.map((item) => (item.id === next.id ? { ...item, dependsOn } : item));
    }
  }
  return writes;
}

const quoted = (todos: readonly Pick<Row, 'title'>[]) =>
  todos.map((todo) => `"${todo.title}"`).join(', ');

const removedLine = (gone: readonly Pick<Row, 'title'>[], steps: readonly Pick<Row, 'title'>[]) =>
  neoStatusLine(REMOVED_EN, [
    {
      code: `question.removed${gone.length > 1 ? 'Many' : 'One'}${steps.length > 1 ? 'Many' : 'One'}`,
      params: { removed: quoted(gone), steps: quoted(steps) },
    },
  ]);

export function neoRemovedPrerequisiteCodes(
  question: Pick<NeoQuestion, 'cause' | 'text' | 'todos' | 'options'>,
  family: readonly Pick<NeoTodo, 'id' | 'title' | 'state'>[]
): { textCodes?: NeoStatusCode[]; optionCodes?: NeoStatusCode[] } {
  if (question.cause !== NEO_REMOVED_PREREQUISITE) return {};
  const rows = question.todos.flatMap((id) => family.filter((todo) => todo.id === id));
  const gone = rows.filter((todo) => todo.state === 'removed');
  const line = removedLine(
    gone,
    rows.filter((todo) => !gone.includes(todo))
  );
  const standard = question.options?.join('\n') === NEO_REMOVED_PREREQUISITE_OPTIONS.join('\n');
  return {
    ...(line.status === question.text ? { textCodes: line.statusCodes } : {}),
    ...(standard ? { optionCodes: OPTION_CODES.map((code) => ({ code, params: {} })) } : {}),
  };
}

export function planNeoTodoRemoval<T extends Row>(
  todo: T,
  family: readonly T[],
  input: { replacedBy?: string | null; dependents?: 'continue' | 'remove' },
  now: number
): { writes: Write<T>[] } {
  const gone = { ...todo, state: 'removed' as const, replacedBy: input.replacedBy ?? null };
  const after = family.map((item) => (item.id === todo.id ? gone : item));
  const writes: Write<T>[] = [];
  const undecided: T[] = [];
  for (const dependent of after.filter(
    (item) => live(item) && prerequisites(after, item.id).includes(todo.id)
  )) {
    const dependsOn = without(after, dependent, [gone]);
    const handed = replacement(after, gone, dependent.id).length > 0;
    if (handed || dependent.startedAt !== null || input.dependents === 'continue')
      writes.push({ todo: dependent, patch: { dependsOn } });
    else undecided.push(dependent);
  }
  if (input.dependents === 'remove') {
    const eased = after.map((item) => {
      const write = writes.find((done) => done.todo.id === item.id);
      return write ? { ...item, ...write.patch } : item;
    });
    const line = removeLine(
      eased,
      undecided.map((item) => eased.find((other) => other.id === item.id) ?? item),
      `Removed with its prerequisite "${todo.title}".`,
      now
    );
    const last = new Map(
      [...writes, ...line].map((write) => [
        write.todo.id,
        {
          todo: family.find((item) => item.id === write.todo.id) ?? write.todo,
          patch: write.patch,
        },
      ])
    );
    return { writes: [...last.values()] };
  }
  return { writes };
}

export function planNeoRemovedPrerequisiteAnswer<T extends Row>(
  question: Pick<NeoQuestion, 'cause' | 'todos'>,
  family: readonly T[],
  answer: NeoQuestionAnswer,
  by: 'button' | 'chat',
  now: number
): Write<T>[] {
  if (question.cause !== NEO_REMOVED_PREREQUISITE) return [];
  const [picked] = [answer].flat();
  const held = family.filter(
    (todo) => question.todos.includes(todo.id) && live(todo) && todo.startedAt === null
  );
  if (picked === NEO_REMOVED_PREREQUISITE_OPTIONS[1] && by === 'button')
    return removeLine(
      family,
      held,
      'The human removed it after its prerequisite was removed.',
      now
    );
  if (picked !== NEO_REMOVED_PREREQUISITE_OPTIONS[0]) return [];
  const decided = (todo: T) =>
    neoTodoCancelledDependencies(family, todo.id).filter((gone) =>
      question.todos.includes(gone.id)
    );
  return held
    .filter((todo) => decided(todo).length > 0)
    .map((todo) => ({ todo, patch: { dependsOn: without(family, todo, decided(todo)) } }));
}
