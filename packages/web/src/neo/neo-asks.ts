import type { NeoAskEntry, NeoTodoEntry } from '@hyperneo/shared/types/neo-ask';

export type NeoDoneTodosPage =
  | { ok: true; todos: NeoTodoEntry[]; doneCount: number; nextOffset: number | null }
  | { ok: false; reason: string };

export type NeoAskGroup = 'attention' | 'running' | 'outcomes';

const holdsBlocked = (entry: Pick<NeoAskEntry, 'todos'>) =>
  entry.todos.some((todo) => todo.state === 'blocked');

export function neoAskEntryGroup(entry: Pick<NeoAskEntry, 'state'>): NeoAskGroup {
  return entry.state === 'done' || entry.state === 'dropped'
    ? 'outcomes'
    : entry.state === 'waiting'
      ? 'attention'
      : 'running';
}

export const neoGoalNeedsNothing = (
  entry: Pick<NeoAskEntry, 'ask' | 'state' | 'todos' | 'questions'>
): boolean =>
  !!entry.ask.doneWhen &&
  neoAskEntryGroup(entry) !== 'attention' &&
  !entry.questions.some((question) => question.state === 'open') &&
  !entry.todos.some(
    (todo) => todo.state === 'blocked' && todo.blockedBy !== 'held' && todo.blockedBy !== 'waiting'
  );

const newestOpenCardAt = (entry: Pick<NeoAskEntry, 'questions'>, held: boolean) =>
  Math.max(
    0,
    ...entry.questions
      .filter((question) => question.state === 'open' && !!question.heldAt === held)
      .map((question) => question.createdAt)
  );

export function neoAskEntriesInOrder<
  T extends Pick<NeoAskEntry, 'ask' | 'state' | 'todos' | 'questions'>,
>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => {
    const waiting = Number(b.state === 'waiting') - Number(a.state === 'waiting');
    if (waiting) return waiting;
    if (a.state === 'waiting') {
      return (
        newestOpenCardAt(b, false) - newestOpenCardAt(a, false) ||
        newestOpenCardAt(b, true) - newestOpenCardAt(a, true) ||
        b.ask.createdAt - a.ask.createdAt ||
        a.ask.id.localeCompare(b.ask.id)
      );
    }
    return Number(holdsBlocked(b)) - Number(holdsBlocked(a));
  });
}

export function neoOpenCards<T extends Pick<NeoAskEntry, 'questions'>>(
  entries: readonly T[]
): { entry: T; question: T['questions'][number] }[] {
  return entries
    .flatMap((entry) =>
      entry.questions
        .filter((question) => question.state === 'open')
        .map((question) => ({ entry, question }))
    )
    .sort(
      (a, b) =>
        Number(!!a.question.heldAt) - Number(!!b.question.heldAt) ||
        b.question.createdAt - a.question.createdAt ||
        a.question.id.localeCompare(b.question.id)
    );
}

export function neoDonePageMerge(
  paged: readonly NeoTodoEntry[],
  known: readonly NeoTodoEntry[],
  page: readonly NeoTodoEntry[],
  restart: boolean
): { paged: NeoTodoEntry[]; stalled: boolean } {
  const seen = new Set((restart ? [] : known).map((todo) => todo.id));
  const fresh = page.filter((todo) => !seen.has(todo.id) && !!seen.add(todo.id));
  return restart
    ? { paged: [...fresh, ...paged.filter((todo) => !seen.has(todo.id))], stalled: false }
    : { paged: [...paged, ...fresh], stalled: fresh.length === 0 };
}
