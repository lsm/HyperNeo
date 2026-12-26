import { readNeoImplementations } from '../todo-work.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { RunDbOp } from '../../../storage/db-gateway/db-op.ts';
import { getDataDir } from '../../data-dir.ts';
import { NEO_BATCH_INLINE_LIMIT } from '../../handoffs/bound-delivery.ts';
import { publishTextHandoff } from '../../handoffs/publish-text.ts';
import {
  neoAttentionCommitRound,
  neoAttentionLegacySessions,
  neoAttentionTold,
} from '../../../storage/repositories/neo-attention-round-write.ts';
import type { NeoTodoSessionRepository } from '../../../storage/repositories/neo-todo-session-repository.ts';
import type { NeoPack } from '../pack-contract.ts';
import { NEO_ATTENTION_KINDS } from './decide.ts';
import type { createNeoGoalRounds, NeoGoal, NeoGoalPlan } from './goal-round.ts';
import {
  type CloneState,
  episodeKey,
  type HeldNeoAttention,
  type NeoCloneBatch,
  type NeoRoundTold,
  planNeoRound,
  planNeoStepRound,
  type ScannedNeoAttention,
} from './round-plan.ts';
import { type NeoStepRow, type NeoStepSnapshot, neoTurnListOf, readNeoSteps } from './sweep.ts';
import { type NeoTurnEffects, planNeoStuckCards, planNeoTurnCards } from './turn-beat.ts';
import {
  type NeoTurnEntry,
  neoTurnWakeEntries,
  onlyNeoCanResolve,
  renderNeoTurnEntry,
} from './turn-list.ts';

type History = Awaited<ReturnType<NeoTurnEffects['told']>>;
type Stall = { entry: NeoTurnEntry; condition: ScannedNeoAttention };
type Facts = {
  entries: NeoTurnEntry[];
  stalls: Stall[];
  steps: NeoStepRow[];
  history: History;
  held: HeldNeoAttention[];
  attentionHistory: NeoRoundTold[];
  goals: NeoGoal[];
};
type Target = { sessionId: string; busy: boolean; legacyOnly: boolean; helperOnly: boolean };
type Clone = {
  state(): CloneState;
  start(batch: NeoCloneBatch): Promise<void>;
};
type Kind = 'sweep' | 'settled' | 'p1' | 'chore';
type Pending = { settled: boolean; sweep: boolean; helperOnly: boolean };

const INACTIVE_HISTORY_RETENTION = 48 * 60 * 60_000;
const STALL_KIND = 'todo.stalled';
const stallKind = NEO_ATTENTION_KINDS.find(({ id }) => id === STALL_KIND);

const episode = ({ id, since }: Pick<NeoTurnEntry, 'id' | 'since'>) => ({
  kind: 'neo.turn_list',
  subject: { type: 'step', id },
  since,
});

const scanStalls = (steps: readonly NeoStepRow[]): Stall[] =>
  steps.flatMap(({ todo, facts }): Stall[] => {
    const { id, askId: matterId, title, updatedAt: since, state, blockedBy, blockedReason } = todo;
    if (state !== 'blocked' || (blockedBy !== 'stalled' && blockedBy !== 'environment')) return [];
    const entry = { id, title: title.slice(0, 200), since, reason: blockedBy };
    const text =
      blockedBy === 'stalled'
        ? `Todo "${entry.title}" (${id}) is still stalled`
        : `${renderNeoTurnEntry(entry)}${blockedReason ? `: ${blockedReason}` : ''}`;
    return [
      {
        entry,
        condition: {
          kind: STALL_KIND,
          subject: { type: 'todo', id },
          since,
          text,
          matterId,
          covered: facts.covered,
          ladder: stallKind?.ladder,
          chore: stallKind?.chore,
        },
      },
    ];
  });

function planSteps(
  { entries, stalls, steps, history, held, attentionHistory, goals }: Facts,
  { busy, legacyOnly, helperOnly }: Target,
  settled: boolean,
  now: number,
  clone: Clone,
  waiting: ReadonlyMap<string, number>,
  goalRunning: (goalId: string) => boolean
) {
  const matters = new Map(steps.map(({ todo }) => [todo.id, todo.askId]));
  const scanned = [
    ...stalls.map(({ condition }) => condition),
    ...entries.map(
      (entry): ScannedNeoAttention => ({
        ...episode(entry),
        text: renderNeoTurnEntry({ ...entry, title: entry.title.slice(0, 200) }),
        matterId: 'askId' in entry ? entry.askId : matters.get(entry.id),
        chore: !onlyNeoCanResolve(entry),
        covered: false,
      })
    ),
  ].map((item) => ({ ...item, waitingSince: waiting.get(episodeKey(item)) }));
  const told = [...history.map((item) => ({ ...item, ...episode(item) })), ...attentionHistory];
  const live = new Set([...entries.map(({ id }) => id), ...steps.map(({ todo }) => todo.id)]);
  const inactive = history
    .filter(({ id, toldAt }) => !live.has(id) && toldAt <= now - INACTIVE_HISTORY_RETENTION)
    .map(({ id }) => id);
  const trigger = { busy, settled, helperOnly };
  const cloneState = legacyOnly ? undefined : clone.state();
  const goalIds = new Set(goals.map(({ id }) => id));
  const forNeo = ({ matterId }: { matterId?: string }) => !matterId || !goalIds.has(matterId);
  const [heldForNeo, scannedForNeo] = [held.filter(forNeo), scanned.filter(forNeo)];
  const plan = heldForNeo.length
    ? planNeoRound(heldForNeo, scannedForNeo, told, trigger, now, cloneState)
    : planNeoStepRound(scannedForNeo, told, trigger, now, cloneState);
  const goalPlans = goals.flatMap((goal): NeoGoalPlan[] => {
    if (goalRunning(goal.id)) return [];
    const mine = ({ matterId }: { matterId?: string }) => matterId === goal.id;
    const next = planNeoRound(
      held.filter(mine),
      scanned.filter(mine),
      told,
      { ...trigger, goal: true },
      now
    );
    return next.message ? [{ goal, plan: next }] : [];
  });
  return { plan, inactive, goalPlans };
}

function planRoundCards({ entries, stalls, steps, history, attentionHistory }: Facts, now: number) {
  const ids = new Set(stalls.map(({ entry }) => entry.id));
  const stallHistory = attentionHistory
    .filter(
      ({ kind, subject }) => kind === STALL_KIND && subject.type === 'todo' && ids.has(subject.id)
    )
    .map(({ subject, since, times, toldAt }) => ({ id: subject.id, since, times, toldAt }));
  return [
    ...planNeoTurnCards(entries, steps, history, now),
    ...planNeoTurnCards(
      stalls.filter(({ condition }) => !condition.covered).map(({ entry }) => entry),
      steps,
      stallHistory,
      now
    ),
  ];
}

async function boundLegacyRound(
  selection: ReturnType<typeof planSteps>,
  { sessionId }: Target
): Promise<ReturnType<typeof planSteps>> {
  const { plan } = selection;
  const { message } = plan;
  if (!message?.legacyNotes || !message.content) return selection;
  const body = JSON.stringify(message.content);
  if (Buffer.byteLength(body) <= NEO_BATCH_INLINE_LIMIT) return selection;
  const reference = await publishTextHandoff(getDataDir(), sessionId, body);
  return {
    ...selection,
    plan: {
      ...plan,
      message: {
        ...message,
        content: [
          {
            type: 'text',
            text: `${message.text}\n\nRead the complete round with handoff.read before acting.`,
          },
          { type: 'text', text: JSON.stringify({ handoffFiles: [reference] }) },
        ],
      },
    },
  };
}

export function createNeoAttentionRound(deps: {
  sessions: NeoTodoSessionRepository;
  packs(): readonly NeoPack[];
  limits(): { running: number; perGroup: number; hold?: string | null };
  turns: NeoTurnEffects;
  messages(now: number): Promise<NeoTurnEntry[]>;
  session(): string | undefined | Promise<string | undefined>;
  busy(sessionId: string): boolean;
  held(sessionId: string, legacyOnly: boolean): Promise<HeldNeoAttention[]>;
  runDbOp: RunDbOp;
  now(): number;
  failed(error: unknown): void;
  clone: Clone;
  goalRounds: Pick<ReturnType<typeof createNeoGoalRounds>, 'running' | 'start'>;
  named(matterIds: readonly string[], neoBusy: boolean): void;
  sessionRetryMs?: number;
}) {
  const readSteps = async (now: number): Promise<NeoStepSnapshot> => {
    const facts = await deps.sessions.read('neoStepFacts', { includeFinishedAsks: true });
    return { facts, steps: await readNeoSteps(facts, deps, now) };
  };
  let waiting = new Map<string, number>();
  const round = (superpipe({})('neo.attention.round') as PipelineAPI)
    .input(['settled', 'now', 'target', 'snapshot'])
    .pipe(
      async (
        now: number,
        { sessionId, legacyOnly }: Target,
        snapshot?: NeoStepSnapshot
      ): Promise<Facts> => {
        const held = await deps.held(sessionId, legacyOnly);
        if (legacyOnly)
          return {
            held,
            entries: [],
            stalls: [],
            steps: [],
            history: [],
            attentionHistory: [],
            goals: [],
          };
        const [{ facts, steps }, history, messages] = await Promise.all([
          snapshot ?? readSteps(now),
          deps.turns.told(),
          deps.messages(now),
        ]);
        const stalls = scanStalls(steps);
        const stalledIds = new Set(stalls.map(({ entry }) => entry.id));
        const keys = [
          ...held.filter((row) => row.repeats),
          ...stalls.map(({ condition }) => condition),
        ].map(({ kind, subject }) => [kind, subject.type, subject.id] as const);
        return {
          entries: neoTurnWakeEntries(
            neoTurnListOf(
              steps,
              facts,
              now,
              messages,
              await readNeoImplementations(
                deps.packs(),
                facts.followUpAsks.flatMap(({ family }) => family)
              )
            )
          ).filter(({ id }) => !stalledIds.has(id)),
          stalls,
          steps,
          history,
          held,
          goals: facts.goals,
          attentionHistory: keys.length ? await deps.runDbOp(neoAttentionTold, keys) : [],
        };
      },
      ['now', 'target', 'snapshot'],
      'facts'
    )
    .pipe(
      (facts: Facts, target: Target, settled: boolean, now: number) =>
        planSteps(facts, target, settled, now, deps.clone, waiting, deps.goalRounds.running),
      ['facts', 'target', 'settled', 'now'],
      'plan'
    )
    .pipe(boundLegacyRound, ['plan', 'target'], 'plan')
    .pipe(
      async (
        { goalPlans }: ReturnType<typeof planSteps>,
        { sessionId }: Target,
        now: number
      ): Promise<void> => {
        await Promise.all(
          goalPlans.map((item) =>
            deps.goalRounds.start(item, async (deliverTo, plan) => {
              const committed = await deps.runDbOp(neoAttentionCommitRound, {
                sessionId,
                deliverTo,
                now,
                plan,
                deliveryMode: 'immediate',
              });
              return committed.kind !== 'stale';
            })
          )
        );
      },
      ['plan', 'target', 'now']
    )
    .pipe(planRoundCards, ['facts', 'now'], 'due')
    .pipe(
      (due: NeoTurnEntry[]) => (due.length ? deps.turns.cards(due) : new Map()),
      'due',
      'matterCards'
    )
    .pipe(planNeoStuckCards, ['due', 'matterCards'], 'stuck')
    .pipe(
      async (
        { plan, inactive }: ReturnType<typeof planSteps>,
        stuck: ReturnType<typeof planNeoStuckCards>,
        { sessionId, legacyOnly }: Target,
        now: number
      ) => {
        for (const { entry, cardId } of stuck.raise)
          if (!(await deps.turns.raise(entry, cardId))) await deps.turns.escalate(entry, now);
        for (const entry of stuck.open) await deps.turns.escalate(entry, now);
        if (!legacyOnly) wakeAtDeadline(plan.rerun ? undefined : plan.nextWakeAt);
        if (!plan.message && !plan.clone && !plan.consume.length && !inactive.length) {
          if (!legacyOnly) waiting = new Map(plan.waiting);
          return;
        }
        const busy = deps.busy(sessionId);
        if (!legacyOnly) deps.named(plan.matters ?? [], busy);
        const committed = await deps.runDbOp(neoAttentionCommitRound, {
          sessionId,
          now,
          plan,
          inactiveSteps: inactive,
          deliveryMode: busy ? 'defer' : 'immediate',
        });
        if (!legacyOnly && committed.kind !== 'stale') waiting = new Map(plan.waiting);
        if (plan.clone && committed.kind !== 'stale') {
          const { text, content, matters, told } = plan.clone;
          await deps.clone.start({
            text,
            content,
            matters,
            told,
            consume: committed.handed ?? [],
          });
        }
        if (plan.rerun && committed.kind !== 'stale')
          queueRound({ settled: false, sweep: legacyOnly, helperOnly: false });
        return committed;
      },
      ['plan', 'stuck', 'target', 'now'],
      'committed'
    )
    .endAsync('committed') as (
    settled: boolean,
    now: number,
    target: Target,
    snapshot?: NeoStepSnapshot
  ) => Promise<ReturnType<typeof neoAttentionCommitRound.run> | undefined>;

  let pending: Pending | undefined;
  let running: Promise<void> | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  function queueRound({ settled, sweep, helperOnly }: Pending) {
    pending ??= { settled: false, sweep: false, helperOnly: true };
    pending.settled ||= settled;
    pending.sweep ||= sweep;
    pending.helperOnly &&= helperOnly;
  }
  function wakeAtDeadline(at: number | undefined) {
    clearTimeout(wakeTimer);
    if (at !== undefined)
      wakeTimer = setTimeout(() => void trigger('sweep'), Math.max(0, at - deps.now()));
  }

  async function drain(sweep?: NeoStepSnapshot) {
    try {
      while (pending) {
        const { settled, sweep: scanLegacy, helperOnly } = pending;
        pending = undefined;
        const snapshot = settled ? undefined : sweep;
        sweep = undefined;
        let sessionId: string | undefined;
        try {
          sessionId = await deps.session();
        } catch (error) {
          deps.failed(error);
          queueRound({ settled, sweep: scanLegacy, helperOnly });
          clearTimeout(wakeTimer);
          wakeTimer = setTimeout(() => void trigger('chore'), deps.sessionRetryMs ?? 1000);
          return;
        }
        const targets = sessionId ? [sessionId] : [];
        if (scanLegacy) {
          const legacySessions = await deps
            .runDbOp(neoAttentionLegacySessions, null)
            .catch((error) => {
              deps.failed(error);
              return [];
            });
          targets.push(...legacySessions.filter((id) => id !== sessionId));
        }
        for (const targetId of targets) {
          const legacyOnly = targetId !== sessionId;
          const targetSettled = settled && !legacyOnly;
          const result = await round(
            targetSettled,
            deps.now(),
            { sessionId: targetId, busy: deps.busy(targetId), legacyOnly, helperOnly },
            legacyOnly ? undefined : snapshot
          ).catch(deps.failed);
          if (result?.kind === 'stale')
            queueRound({
              settled: targetSettled,
              sweep: !targetSettled && !helperOnly,
              helperOnly,
            });
        }
      }
    } finally {
      running = undefined;
    }
  }
  function trigger(kind: Kind, snapshot?: NeoStepSnapshot) {
    queueRound({
      settled: kind === 'settled',
      sweep: kind === 'sweep',
      helperOnly: kind === 'chore',
    });
    running ??= Promise.resolve().then(() => drain(snapshot));
    return running;
  }
  return {
    trigger,
    async dispose() {
      await running;
      clearTimeout(wakeTimer);
    },
  };
}
