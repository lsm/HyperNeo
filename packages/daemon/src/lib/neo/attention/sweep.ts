import { neoAskPlanGap } from '../todo-follow-up.ts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodoSessionRepository } from '../../../storage/repositories/neo-todo-session-repository.ts';
import { planWorkQueue } from '../../work-queue/capacity.ts';
import type { NeoPack } from '../pack-contract.ts';
import { isNeoTodoWorkerWait } from '../todo-worker-wait.ts';
import type { NeoAttentionEvent } from './decide.ts';
import { neoStepParked, neoStepPlace } from '../human-queue.ts';
import { type NeoStepFacts, nextStepOwner } from './owner.ts';
import type { NeoTurnEffects } from './turn-beat.ts';
import {
  type NeoTurnEntry,
  neoTurnList,
  planNeoTurnEscalation,
  planNeoTurnList,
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
  cards: Facts['cards'],
  now: number
): NeoTurnEntry[] {
  const owners = new Map(
    [...neoStepOwners(steps, cards)].flatMap(([id, { place }]) =>
      place.state === 'working' && place.mover === 'neo'
        ? [[id, { owner: 'neo' as const, reason: place.reason, since: place.since }] as const]
        : []
    )
  );
  return neoTurnList(
    steps.map((row) => row.todo),
    owners,
    now
  );
}

function planNeoSweepEvents(
  steps: readonly NeoStepRow[],
  { followUpAsks, unapproved }: Pick<Facts, 'followUpAsks' | 'unapproved'>
): NeoAttentionEvent[] {
  const followUps: NeoAttentionEvent[] = [];
  for (const { ask, family } of followUpAsks) {
    const gap = neoAskPlanGap(ask.id, family);
    if (!gap) continue;
    const { todo, reason } = gap;
    followUps.push({
      kind: 'todo.follow_up_missing',
      subject: { type: 'ask', id: ask.id },
      since: todo.finishedAt ?? todo.updatedAt,
      facts: { title: todo.title, todoId: todo.id, askTitle: ask.title, reason },
    });
  }
  return [
    ...steps.flatMap((row) => {
      const next = owner(row);
      return next.owner === 'neo' && (row.todo.approvedAt !== null || row.todo.startedAt !== null)
        ? [
            {
              kind: 'todo.neo_step',
              subject: { type: 'todo', id: row.todo.id },
              since: next.since,
              facts:
                row.todo.blockedBy === 'waiting' && row.todo.wait
                  ? {
                      waitSince: row.todo.wait.since,
                      reason: next.reason,
                      detail: row.todo.wait.failed
                        ? `${row.todo.blockedReason} (${row.todo.wait.failed.url} ${row.todo.wait.failed.reason})`
                        : row.todo.blockedReason,
                    }
                  : {
                      title: row.todo.title,
                      reason: next.reason,
                      requestFrom: row.todo.named?.requestFrom,
                      detail:
                        next.reason === 'failed'
                          ? (row.todo.blockedReason ?? row.todo.reason ?? '').replace(
                              /[.。\s]+$/,
                              ''
                            )
                          : '',
                    },
            },
          ]
        : [];
    }),
    ...followUps,
    ...unapproved.map((todo) => ({
      kind: 'todo.unworked',
      subject: { type: 'todo', id: todo.id },
      since: todo.updatedAt,
      facts: {
        reason: 'unapproved',
        text: `Todo "${todo.title}" (${todo.id}) cannot start: it was not approved. Review it with neo.todo.read.`,
      },
    })),
  ];
}

export function createNeoAttentionSweep(deps: {
  sessions: NeoTodoSessionRepository;
  packs(): readonly NeoPack[];
  limits(): Limits;
  scan(now: number, waiting: readonly NeoStepRow[]): Promise<readonly NeoAttentionEvent[]>;
  tell(event: NeoAttentionEvent, now: number): Promise<unknown>;
  failed(event: NeoAttentionEvent, error: unknown): void;
  turns?: NeoTurnEffects;
}) {
  const turns = deps.turns;
  return (superpipe({})('neo.attention.sweep') as PipelineAPI)
    .input(['now'])
    .pipe(() => deps.sessions.read('neoStepFacts'), 'now', 'facts')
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
      (steps: NeoStepRow[], facts: Facts, scanned: readonly NeoAttentionEvent[]) => [
        ...planNeoSweepEvents(steps, facts),
        ...scanned,
      ],
      ['steps', 'facts', 'scanned'],
      'events'
    )
    .pipe(
      async (events: NeoAttentionEvent[], now: number) => {
        for (const event of events)
          await deps.tell(event, now).catch((error) => deps.failed(event, error));
      },
      ['events', 'now'],
      'told'
    )
    .pipe(
      (steps: NeoStepRow[], facts: Facts, now: number) => {
        const list = neoTurnListOf(steps, facts.cards, now);
        if (!turns || !list.length) return list;
        const { opened, lastAt } = turns.carded(list);
        const back = list.map((entry) => {
          const row = steps.find((step) => step.todo.id === entry.id);
          return {
            ...entry,
            since: Math.max(
              entry.since,
              row?.todo.updatedAt ?? 0,
              row?.facts.cardClosedAt ?? 0,
              lastAt.get(entry.id) ?? 0
            ),
          };
        });
        const late = new Set(planNeoTurnEscalation(back, opened, now).map((entry) => entry.id));
        for (const entry of list) if (late.has(entry.id)) turns.escalate(entry, now);
        return list.filter((entry) => !late.has(entry.id));
      },
      ['steps', 'facts', 'now'],
      'turnList'
    )
    .pipe(
      async (list: NeoTurnEntry[], now: number) => {
        if (!turns || !list.length) return;
        if (planNeoTurnList(list, await turns.lastShownAt(), now, 'beat') === 'none') return;
        const event: NeoAttentionEvent = {
          kind: 'neo.turn_list',
          subject: { type: 'neo', id: 'turn_list' },
          since: now,
          facts: { text: renderNeoTurnList(list, now) },
        };
        const outcome = await deps.tell(event, now).catch((error) => deps.failed(event, error));
        if (outcome && typeof outcome === 'object' && 'told' in outcome) await turns.markShown(now);
      },
      ['turnList', 'now'],
      'beat'
    )
    .endAsync('beat') as (now: number) => Promise<void>;
}
