import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  neoHumanQueueCounts,
  type NeoHumanQueue,
  type NeoHumanQueueItem,
} from '@hyperneo/shared/types/neo-snapshot';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  type NeoStepFacts,
  type NeoStepOwner,
  type NeoStepReason,
  nextStepOwner,
} from './attention/owner.ts';
import { neoTodoCovered } from './todo-state.ts';

export type NeoStepPlaceFacts = NeoStepFacts & { parked: boolean };

export type NeoStepPlace =
  | { state: 'working'; mover: 'worker' | 'daemon' }
  | { state: 'working'; mover: 'neo'; reason: NeoStepReason; since: number }
  | { state: 'human'; mover: 'human' }
  | { state: 'waiting'; mover: 'prerequisite' | 'pack' | 'condition' | 'time' }
  | { state: 'set_aside'; mover: 'human' };

export function placeByCards(
  facts: NeoStepPlaceFacts
): { value: NeoStepFacts } | { reason: NeoStepPlace } {
  if (facts.covered && !facts.parked) return { reason: { state: 'human', mover: 'human' } };
  if (facts.covered || facts.held) return { reason: { state: 'set_aside', mover: 'human' } };
  return { value: facts };
}

export function placeByOwner(facts: NeoStepFacts): NeoStepPlace {
  const owner = nextStepOwner(facts);
  switch (owner.owner) {
    case 'neo':
      return { state: 'working', mover: 'neo', reason: owner.reason, since: owner.since };
    case 'worker':
    case 'daemon':
      return { state: 'working', mover: owner.owner };
    case 'prerequisite':
    case 'pack':
      return { state: 'waiting', mover: owner.owner };
    case 'nobody':
      return { state: 'waiting', mover: facts.todo.wait?.until ? 'condition' : 'time' };
    case 'human':
      return { state: 'human', mover: 'human' };
  }
}

export const neoStepPlace = (superpipe({})('neo.step.place') as PipelineAPI)
  .input(['facts'])
  .pipe(placeByCards, 'facts', 'result:place')
  .pipe(placeByOwner, 'place', 'place')
  .end('place') as (facts: NeoStepPlaceFacts) => NeoStepPlace;

const UNFINISHED: readonly NeoTodo['state'][] = ['todo', 'doing', 'blocked'];

type StepOwner = NeoStepOwner & Partial<Pick<NeoStepFacts, 'worker'>>;
type QueueTodo = Extract<NeoHumanQueueItem, { todoId: string }>;

type HeldTodo = Pick<NeoTodo, 'blockedBy' | 'blockedReason'>;

const withReason = (reason: string | null | undefined) => (reason ? { reason } : {});

function queueStep(
  row: StepOwner | undefined,
  todo: Partial<HeldTodo>,
  packStatus: string | null
): Pick<QueueTodo, 'step' | 'waitingOn' | 'reason'> {
  switch (row?.owner) {
    case 'worker':
      if (row.worker?.status === 'running') return { step: 'working' };
      if (row.worker?.status === 'queued') return { step: 'waiting', waitingOn: 'daemon' };
      return {};
    case 'pack':
      return { step: 'waiting', waitingOn: 'pack', ...withReason(packStatus) };
    case 'prerequisite':
      return { step: 'waiting', waitingOn: 'earlier_step' };
    case 'daemon':
      return { step: 'waiting', waitingOn: 'daemon' };
    case 'nobody':
      return todo.blockedBy === 'waiting'
        ? { step: 'waiting', waitingOn: 'condition', ...withReason(todo.blockedReason) }
        : { step: 'held' };
    case 'neo':
      return { step: 'waiting', waitingOn: 'neo' };
    case 'human':
      return { step: 'you' };
    default:
      return {};
  }
}

export function neoHumanQueue(input: {
  questions: readonly Pick<
    NeoQuestion,
    'id' | 'askId' | 'state' | 'text' | 'todos' | 'heldAt' | 'createdAt'
  >[];
  todos: readonly (Pick<NeoTodo, 'id' | 'askId' | 'title' | 'state' | 'named'> &
    Partial<HeldTodo>)[];
  owners: ReadonlyMap<string, StepOwner>;
  packStatus?: (todoId: string) => string | null;
}): NeoHumanQueue {
  const cards = input.questions.filter((card) => card.state === 'open');
  const items: NeoHumanQueueItem[] = [
    ...[...cards]
      .sort(
        (a, b) =>
          Number(!!a.heldAt) - Number(!!b.heldAt) ||
          b.createdAt - a.createdAt ||
          a.id.localeCompare(b.id)
      )
      .map((card) => ({
        step: card.heldAt ? ('held' as const) : ('you' as const),
        askId: card.askId,
        questionId: card.id,
        text: card.text,
        todos: input.todos
          .filter((todo) => card.todos.includes(todo.id))
          .map(({ id, title }) => ({ id, title })),
      })),
    ...input.todos
      .filter(
        (todo) =>
          UNFINISHED.includes(todo.state) &&
          typeof todo.named?.requestFrom !== 'string' &&
          !neoTodoCovered(todo, cards)
      )
      .map((todo): QueueTodo => {
        const row = input.owners.get(todo.id);
        return {
          askId: todo.askId,
          todoId: todo.id,
          title: todo.title,
          owner: row?.owner ?? null,
          ...queueStep(
            row,
            todo,
            row?.owner === 'pack' ? (input.packStatus?.(todo.id) ?? null) : null
          ),
        };
      }),
  ];
  return { items, counts: neoHumanQueueCounts({ items }) };
}
