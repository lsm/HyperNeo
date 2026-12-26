import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodoSessionRepository } from '../../../storage/repositories/neo-todo-session-repository.ts';
import { planWorkQueue } from '../../work-queue/capacity.ts';
import { neoStepParked, neoStepPlace } from '../human-queue.ts';
import type { NeoPack, NeoPackStuck } from '../pack-contract.ts';
import { neoAskPlanGap } from '../todo-follow-up.ts';
import { isNeoTodoWorkerWait } from '../todo-worker-wait.ts';
import type { NeoAttentionEvent } from './decide.ts';
import { hasActiveWorker, type NeoStepFacts, nextStepOwner } from './owner.ts';
import { type NeoTurnEntry, neoTurnList } from './turn-list.ts';

export type NeoStepRow = { todo: NeoTodo; facts: Omit<NeoStepFacts, 'todo'> };
export type NeoStepRead = { todo: NeoTodo; facts: Omit<NeoStepFacts, 'todo' | 'now'> };
type Facts = ReturnType<NeoTodoSessionRepository['neoStepFacts']>;
export type NeoStepSnapshot = { facts: Facts; steps: NeoStepRow[] };
type Limits = { running: number; perGroup: number; hold?: string | null };

const owner = ({ todo, facts }: NeoStepRow) => nextStepOwner({ ...facts, todo });

export async function neoPackWaiting(
  packs: readonly NeoPack[],
  todos: readonly NeoTodo[],
  hook: 'waiting' | 'parked' = 'waiting'
): Promise<Set<string>> {
  const waiting = new Set<string>();
  for (const pack of packs) {
    const asked = todos.filter(
      (todo) => !waiting.has(todo.id) && (!todo.check || pack.id === todo.check.pack)
    );
    const read = pack.todos?.[hook] ?? pack.todos?.waiting;
    if (!asked.length || !read) continue;
    for (const id of await read.call(pack.todos, asked)) waiting.add(id);
  }
  return waiting;
}

async function neoPackStuck(
  packs: readonly NeoPack[],
  todos: readonly NeoTodo[],
  now: number
): Promise<ReadonlyMap<string, NeoPackStuck>> {
  const found = await Promise.all(
    packs.map((pack) => {
      const asked = todos.filter((todo) =>
        todo.blockedBy === 'waiting'
          ? todo.wait?.until?.pack === pack.id
          : !todo.check || pack.id === todo.check.pack
      );
      return asked.length ? pack.todos?.stuck?.(asked, now) : undefined;
    })
  );
  return new Map(found.flatMap((entries) => [...(entries ?? [])]));
}

export function planNeoQueueHolds(facts: Facts, { running, perGroup }: Limits): NeoStepRead[] {
  const { queued } = planWorkQueue(facts.candidates, facts.running, { running, perGroup });
  return facts.steps.map((row) =>
    queued.includes(row.todo.id) ||
    (row.facts.start === 'ready' && isNeoTodoWorkerWait(row.todo.reason))
      ? { ...row, facts: { ...row.facts, start: 'held' } }
      : row
  );
}

export async function readNeoSteps(
  facts: Facts,
  deps: { packs(): readonly NeoPack[]; limits(): Limits },
  now: number
): Promise<NeoStepRow[]> {
  const steps = planNeoQueueHolds(facts, deps.limits()).map((row) => ({
    ...row,
    facts: { ...row.facts, now },
  }));
  const waiting = await neoPackWaiting(
    deps.packs(),
    steps.flatMap((row) => {
      const launching = row.todo.state === 'doing' && !row.facts.worker;
      return !row.facts.held && (launching || owner(row).owner === 'neo') ? [row.todo] : [];
    })
  );
  const stuck = await neoPackStuck(
    deps.packs(),
    steps.flatMap(({ todo }) =>
      waiting.has(todo.id) || todo.blockedBy === 'waiting' ? [todo] : []
    ),
    now
  );
  return steps.map((row) => ({
    ...row,
    facts: {
      ...row.facts,
      packWaiting: waiting.has(row.todo.id),
      packStuck: stuck.get(row.todo.id),
    },
  }));
}

export const neoStepOwners = (steps: readonly NeoStepRow[], cards: Facts['cards']) =>
  new Map(
    steps.map((row) => [
      row.todo.id,
      {
        ...owner(row),
        workerActive: hasActiveWorker(row.todo, row.facts.worker),
        place: neoStepPlace({
          ...row.facts,
          todo: row.todo,
          parked: neoStepParked(row.todo.id, cards),
        }),
      },
    ])
  );

export function neoTurnListOf(
  steps: readonly NeoStepRow[],
  { cards, followUpAsks, finishedAsks }: Pick<Facts, 'cards' | 'followUpAsks' | 'finishedAsks'>,
  now: number,
  messages: readonly NeoTurnEntry[] = [],
  implementationKinds?: ReadonlySet<string>
): NeoTurnEntry[] {
  const eligible = steps.filter(
    ({ todo }) =>
      todo.approvedAt !== null || todo.startedAt !== null || todo.blockedBy === 'waiting'
  );
  const owners = new Map(
    [...neoStepOwners(eligible, cards)].flatMap(([id, { place }]) =>
      place.state === 'working' && place.mover === 'neo'
        ? [
            [
              id,
              {
                owner: 'neo' as const,
                reason: place.reason,
                since: place.since,
                ...(place.detail && { detail: place.detail }),
              },
            ] as const,
          ]
        : []
    )
  );
  const gaps = followUpAsks.flatMap(({ ask, family }) => {
    const gap = neoAskPlanGap(ask.id, family, { implementationKinds });
    if (!gap) return [];
    const { todo } = gap;
    return [
      {
        id: todo.id,
        title: todo.title,
        askId: ask.id,
        since: todo.finishedAt ?? todo.updatedAt,
        reason: 'follow_up_missing' as const,
        ...(gap.action ? { detail: gap.action } : {}),
      },
    ];
  });
  const gapAsks = new Set(gaps.map((entry) => entry.askId));
  const finished = finishedAsks
    .filter(({ id }) => !gapAsks.has(id))
    .map(
      ({ id, title, since }): NeoTurnEntry => ({
        id,
        title,
        since,
        askId: id,
        reason: 'ask_finished',
      })
    );
  return neoTurnList(
    steps.map((row) => row.todo),
    owners,
    now,
    [...gaps, ...finished, ...messages]
  );
}

function planNeoSweepEvents({ unapproved }: Pick<Facts, 'unapproved'>): NeoAttentionEvent[] {
  return unapproved.map((todo) => ({
    kind: 'todo.unworked',
    subject: { type: 'todo', id: todo.id },
    since: todo.updatedAt,
    facts: {
      reason: 'unapproved',
      text: `Todo "${todo.title}" (${todo.id}) cannot start: it was not approved. Review it with neo.todo.read.`,
    },
  }));
}

export function createNeoAttentionSweep(deps: {
  sessions: NeoTodoSessionRepository;
  packs(): readonly NeoPack[];
  limits(): Limits;
  scan(now: number, waiting: readonly NeoStepRow[]): Promise<readonly NeoAttentionEvent[]>;
  tell(event: NeoAttentionEvent, now: number): Promise<unknown>;
  failed(event: NeoAttentionEvent, error: unknown): void;
  round?(snapshot: NeoStepSnapshot): Promise<void> | undefined;
}) {
  return (superpipe({})('neo.attention.sweep') as PipelineAPI)
    .input(['now'])
    .pipe(
      () => deps.sessions.read('neoStepFacts', { includeFinishedAsks: !!deps.round }),
      'now',
      'facts'
    )
    .pipe((facts: Facts, now: number) => readNeoSteps(facts, deps, now), ['facts', 'now'], 'steps')
    .pipe(
      (now: number, steps: NeoStepRow[]) =>
        deps.scan(
          now,
          steps.filter((row) => owner(row).owner === 'pack')
        ),
      ['now', 'steps'],
      'scanned'
    )
    .pipe(
      (facts: Facts, scanned: readonly NeoAttentionEvent[]) => [
        ...planNeoSweepEvents(facts),
        ...scanned,
      ],
      ['facts', 'scanned'],
      'events'
    )
    .pipe(
      async (events: NeoAttentionEvent[], now: number, facts: Facts, steps: NeoStepRow[]) => {
        for (const event of events)
          await deps.tell(event, now).catch((error) => deps.failed(event, error));
        await deps.round?.({ facts, steps });
      },
      ['events', 'now', 'facts', 'steps'],
      'delivered'
    )
    .endAsync('delivered') as (now: number) => Promise<void>;
}
