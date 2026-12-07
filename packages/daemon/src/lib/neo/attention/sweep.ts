import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodoSessionRepository } from '../../../storage/repositories/neo-todo-session-repository.ts';
import { planWorkQueue } from '../../work-queue/capacity.ts';
import { neoStepParked, neoStepPlace } from '../human-queue.ts';
import type { NeoPack } from '../pack-contract.ts';
import { neoAskPlanGap } from '../todo-follow-up.ts';
import { isNeoTodoWorkerWait } from '../todo-worker-wait.ts';
import type { NeoAttentionEvent } from './decide.ts';
import { type NeoStepFacts, nextStepOwner } from './owner.ts';
import type { NeoTurnEffects } from './turn-beat.ts';
import {
  type NeoTurnEntry,
  type NeoTurnTold,
  neoTurnList,
  neoTurnTimes,
  planNeoTurnEscalation,
  planNeoTurnList,
  planNeoTurnTold,
  renderNeoTurnList,
} from './turn-list.ts';

export type NeoStepRow = { todo: NeoTodo; facts: Omit<NeoStepFacts, 'todo'> };
export type NeoStepRead = { todo: NeoTodo; facts: Omit<NeoStepFacts, 'todo' | 'now'> };
type Facts = ReturnType<NeoTodoSessionRepository['neoStepFacts']>;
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
      const next = owner(row);
      return !row.facts.held && next.owner === 'neo' ? [row.todo] : [];
    })
  );
  return steps.map((row) =>
    waiting.has(row.todo.id) ? { ...row, facts: { ...row.facts, packWaiting: true } } : row
  );
}

export const neoStepOwners = (steps: readonly NeoStepRow[], cards: Facts['cards']) =>
  new Map(
    steps.map((row) => [
      row.todo.id,
      {
        ...owner(row),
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
  messages: readonly NeoTurnEntry[] = []
): NeoTurnEntry[] {
  const eligible = steps.filter(
    ({ todo }) =>
      todo.approvedAt !== null || todo.startedAt !== null || todo.blockedBy === 'waiting'
  );
  const owners = new Map(
    [...neoStepOwners(eligible, cards)].flatMap(([id, { place }]) =>
      place.state === 'working' && place.mover === 'neo'
        ? [[id, { owner: 'neo' as const, reason: place.reason, since: place.since }] as const]
        : []
    )
  );
  const gaps = followUpAsks.flatMap(({ ask, family }) => {
    const gap = neoAskPlanGap(ask.id, family);
    if (!gap) return [];
    const { todo } = gap;
    return [
      {
        id: todo.id,
        title: todo.title,
        askId: ask.id,
        since: todo.finishedAt ?? todo.updatedAt,
        reason: 'follow_up_missing' as const,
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
  turns?: NeoTurnEffects;
  messages?(now: number): Promise<NeoTurnEntry[]>;
}) {
  const turns = deps.turns;
  return (superpipe({})('neo.attention.sweep') as PipelineAPI)
    .input(['now'])
    .pipe(() => deps.sessions.read('neoStepFacts', { includeFinishedAsks: true }), 'now', 'facts')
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
      async (steps: NeoStepRow[], facts: Facts, now: number) =>
        neoTurnListOf(steps, facts, now, await deps.messages?.(now)).filter(
          ({ reason }) => reason !== 'plan_check_failed' && reason !== 'plan_check_silent'
        ),
      ['steps', 'facts', 'now'],
      'turnList'
    )
    .pipe(async () => (await turns?.told()) ?? [], 'now', 'told')
    .pipe(
      (list: NeoTurnEntry[], steps: NeoStepRow[], told: NeoTurnTold[], now: number) =>
        planNeoTurnEscalation(
          list.map((entry) => ({
            ...entry,
            woken: neoTurnTimes(entry, told),
            since: Math.max(
              entry.since,
              steps.find((step) => step.todo.id === entry.id)?.todo.updatedAt ?? 0
            ),
          })),
          new Set(),
          now
        ),
      ['turnList', 'steps', 'told', 'now'],
      'due'
    )
    .pipe(
      async (
        events: NeoAttentionEvent[],
        list: NeoTurnEntry[],
        due: NeoTurnEntry[],
        told: NeoTurnTold[],
        now: number
      ) => {
        for (const event of events)
          await deps.tell(event, now).catch((error) => deps.failed(event, error));
        if (!turns || !list.length) return;
        const opened = due.length ? turns.opened(due) : new Set<string>();
        const late = new Set(due.filter(({ id }) => !opened.has(id)).map(({ id }) => id));
        for (const entry of list) if (late.has(entry.id)) turns.escalate(entry, now);
        if (planNeoTurnList(list, await turns.lastShownAt(), now, 'beat', told) === 'none') return;
        const event: NeoAttentionEvent = {
          kind: 'neo.turn_list',
          subject: { type: 'neo', id: 'turn_list' },
          since: now,
          facts: { text: renderNeoTurnList(list, now) },
        };
        const outcome = await deps.tell(event, now).catch((error) => deps.failed(event, error));
        if (outcome && typeof outcome === 'object' && 'told' in outcome)
          await turns.markTold(now, planNeoTurnTold(list, told));
      },
      ['events', 'turnList', 'due', 'told', 'now'],
      'beat'
    )
    .endAsync('beat') as (now: number) => Promise<void>;
}
