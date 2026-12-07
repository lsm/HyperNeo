import superpipe, { type PipelineAPI } from 'superpipe';
import type { RunDbOp } from '../../../storage/db-gateway/db-op.ts';
import { neoAttentionCommitRound } from '../../../storage/repositories/neo-attention-round-write.ts';
import type { NeoTodoSessionRepository } from '../../../storage/repositories/neo-todo-session-repository.ts';
import type { NeoPack } from '../pack-contract.ts';
import { type NeoRoundTold, planNeoStepRound, type ScannedNeoAttention } from './round-plan.ts';
import { type NeoStepRow, neoTurnListOf, readNeoSteps } from './sweep.ts';
import { type NeoTurnEffects, planNeoTurnCards } from './turn-beat.ts';
import { type NeoTurnEntry, neoTurnWakeEntries, renderNeoTurnEntry } from './turn-list.ts';

type History = Awaited<ReturnType<NeoTurnEffects['told']>>;
type Facts = { entries: NeoTurnEntry[]; steps: NeoStepRow[]; history: History };
type Target = { sessionId: string; busy: boolean };
type Kind = 'sweep' | 'settled';

const INACTIVE_HISTORY_RETENTION = 48 * 60 * 60_000;

const episode = ({ id, since }: Pick<NeoTurnEntry, 'id' | 'since'>) => ({
  kind: 'neo.turn_list',
  subject: { type: 'step', id },
  since,
});

function planSteps(
  { entries, steps, history }: Facts,
  { busy }: Target,
  settled: boolean,
  now: number
) {
  const scanned = entries.map(
    (entry): ScannedNeoAttention => ({
      ...episode(entry),
      text: renderNeoTurnEntry({ ...entry, title: entry.title.slice(0, 200) }),
      covered: false,
    })
  );
  const told = history.map((item): NeoRoundTold => ({ ...item, ...episode(item) }));
  const live = new Set([...entries.map(({ id }) => id), ...steps.map(({ todo }) => todo.id)]);
  const inactive = history
    .filter(({ id, toldAt }) => !live.has(id) && toldAt <= now - INACTIVE_HISTORY_RETENTION)
    .map(({ id }) => id);
  return { plan: planNeoStepRound(scanned, told, { busy, settled }, now), inactive };
}

export function createNeoAttentionRound(deps: {
  sessions: NeoTodoSessionRepository;
  packs(): readonly NeoPack[];
  limits(): { running: number; perGroup: number; hold?: string | null };
  turns: NeoTurnEffects;
  messages(now: number): Promise<NeoTurnEntry[]>;
  session(): string | undefined;
  busy(sessionId: string): boolean;
  write: RunDbOp;
  now(): number;
  failed(error: unknown): void;
}) {
  const round = (superpipe({})('neo.attention.round') as PipelineAPI)
    .input(['settled', 'now', 'target'])
    .pipe(
      async (now: number) => {
        const facts = await deps.sessions.read('neoStepFacts', { includeFinishedAsks: true });
        const [steps, history, messages] = await Promise.all([
          readNeoSteps(facts, deps, now),
          deps.turns.told(),
          deps.messages(now),
        ]);
        return {
          entries: neoTurnWakeEntries(neoTurnListOf(steps, facts, now, messages)),
          steps,
          history,
        };
      },
      'now',
      'facts'
    )
    .pipe(planSteps, ['facts', 'target', 'settled', 'now'], 'plan')
    .pipe(
      ({ entries, steps, history }: Facts, now: number) =>
        planNeoTurnCards(entries, steps, history, now),
      ['facts', 'now'],
      'due'
    )
    .pipe(
      async (
        { plan, inactive }: ReturnType<typeof planSteps>,
        due: NeoTurnEntry[],
        { history }: { history: History },
        { sessionId }: Target,
        now: number
      ) => {
        const opened = due.length ? deps.turns.opened(due) : new Set<string>();
        const lastTold = new Map(history.map(({ id, toldAt }) => [id, toldAt]));
        for (const entry of due)
          if (!opened.has(entry.id)) deps.turns.escalate(entry, now, lastTold.get(entry.id));
        if (plan.message || inactive.length)
          await deps.write(neoAttentionCommitRound, {
            sessionId,
            now,
            plan,
            inactiveSteps: inactive,
            deliveryMode: deps.busy(sessionId) ? 'defer' : 'immediate',
          });
      },
      ['plan', 'due', 'facts', 'target', 'now'],
      'committed'
    )
    .endAsync('committed') as (settled: boolean, now: number, target: Target) => Promise<void>;

  let pending: Kind | undefined;
  let running: Promise<void> | undefined;
  async function drain() {
    try {
      while (pending) {
        const settled = pending === 'settled';
        pending = undefined;
        const sessionId = deps.session();
        if (sessionId)
          await round(settled, deps.now(), { sessionId, busy: deps.busy(sessionId) }).catch(
            deps.failed
          );
      }
    } finally {
      running = undefined;
    }
  }
  return {
    trigger: (trigger: Kind) => {
      if (pending !== 'settled') pending = trigger;
      running ??= Promise.resolve().then(drain);
      return running;
    },
    drain: () => running,
  };
}
