import type { Session } from '@hyperneo/shared';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { fillPrompt, NEO_GOAL_ROUND } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { CreateSessionParams } from '../../session/session-lifecycle.ts';
import { NEO_CHILD_LIMIT, neoChildSession } from '../child-session.ts';
import { NEO_GOAL_PREFIX } from '../session-policy.ts';
import type { planNeoRound } from './round-plan.ts';

export type NeoGoal = { id: string; title: string; doneWhen: string };
type RoundPlan = ReturnType<typeof planNeoRound>;
export type NeoGoalPlan = { goal: NeoGoal; plan: RoundPlan };
type Running = { goalId: string; working: boolean; timer: ReturnType<typeof setTimeout> };
type Commit = (sessionId: string, plan: RoundPlan) => Promise<boolean>;

type Step = Pick<NeoTodo, 'id' | 'title' | 'state' | 'report' | 'evidence' | 'finishedAt'>;

const STEP_CHARS = 1500;
const STEPS_CHARS = 12_000;

export function renderNeoGoalSteps(todos: readonly Step[]): string {
  const done = todos
    .filter(({ state }) => state === 'done')
    .toSorted((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  const shown: string[] = [];
  let left = STEPS_CHARS;
  for (const { id, title, report, evidence } of done.toReversed()) {
    const result =
      [report, evidence && `Closed on: ${evidence}`].filter(Boolean).join('\n') ||
      'no result was saved; read the todo and its worker.';
    const text = result.length > STEP_CHARS ? `${result.slice(0, STEP_CHARS)}… [cut]` : result;
    const line = `- ${title} (${id}): ${text.replace(/\r?\n/g, '\n  ')}`;
    if (line.length > left) break;
    left -= line.length;
    shown.unshift(line);
  }
  const earlier = done.length - shown.length;
  return [
    ...(earlier
      ? [`${earlier} earlier steps are not shown; page them with neo.matter.doneTodos.`]
      : []),
    ...(shown.length ? shown : ['None yet.']),
  ].join('\n');
}

export function briefNeoGoalRound({ goal, plan }: NeoGoalPlan, todos: readonly Step[]): RoundPlan {
  if (!plan.message) return plan;
  const { text, content } = plan.message;
  const { id: matterId, title, doneWhen } = goal;
  const steps = renderNeoGoalSteps(todos);
  const brief = (round: string) =>
    fillPrompt(NEO_GOAL_ROUND, { matterId, title, doneWhen, steps, round }).trim();
  return {
    ...plan,
    message: {
      ...plan.message,
      text: brief(text),
      ...(content && { content: [{ type: 'text' as const, text: brief('') }, ...content] }),
    },
  };
}

export function createNeoGoalRounds(deps: {
  neo(): Session | null;
  steps(matterId: string): Promise<readonly Step[]>;
  create(params: CreateSessionParams): Promise<string>;
  close(sessionId: string): Promise<void>;
  archive(sessionId: string): Promise<void>;
  sessions(): Session[];
  failed(error: unknown): void;
  released(): void;
}) {
  const active = new Map<string, Running>();
  const retire = async (sessionId: string, again = true) => {
    const running = active.get(sessionId);
    if (!running) return;
    clearTimeout(running.timer);
    await deps.close(sessionId).catch(deps.failed);
    active.delete(sessionId);
    if (again) deps.released();
    await deps.archive(sessionId).catch(deps.failed);
  };
  const start = (superpipe({})('neo.goal.round.start') as PipelineAPI)
    .input(['item', 'sessionId', 'commit'])
    .pipe(
      (_item: NeoGoalPlan) => {
        const neo = deps.neo();
        return neo ? { value: neo } : { reason: false };
      },
      'item',
      'result:started'
    )
    .pipe(
      (neo: Session, { goal }: NeoGoalPlan, sessionId: string) =>
        deps.create(neoChildSession(neo, sessionId, goal.title)),
      ['started', 'item', 'sessionId'],
      'created'
    )
    .pipe(({ goal }: NeoGoalPlan) => deps.steps(goal.id), 'item', 'steps')
    .pipe(briefNeoGoalRound, ['item', 'steps'], 'plan')
    .pipe(
      (commit: Commit, created: string, plan: RoundPlan) => commit(created, plan),
      ['commit', 'created', 'plan'],
      'started'
    )
    .endAsync('started') as (
    item: NeoGoalPlan,
    sessionId: string,
    commit: Commit
  ) => Promise<boolean>;
  return {
    running: (goalId: string) => [...active.values()].some((round) => round.goalId === goalId),
    async start(item: NeoGoalPlan, commit: Commit) {
      const sessionId = `${NEO_GOAL_PREFIX}${crypto.randomUUID()}`;
      const timer = setTimeout(() => void retire(sessionId), NEO_CHILD_LIMIT);
      active.set(sessionId, { goalId: item.goal.id, working: false, timer });
      const started = await start(item, sessionId, commit).catch((error: unknown) => {
        deps.failed(error);
        return false;
      });
      if (!started) await retire(sessionId, false);
    },
    observe(sessionId: string, status: string | undefined) {
      const running = active.get(sessionId);
      if (!running || !status) return;
      if (status === 'processing') running.working = true;
      else if (running.working && (status === 'idle' || status === 'interrupted'))
        void retire(sessionId);
    },
    async recover() {
      for (const { id, status } of deps.sessions()) {
        if (!id.startsWith(NEO_GOAL_PREFIX) || status === 'archived') continue;
        if (status !== 'ended') await deps.close(id).catch(deps.failed);
        await deps.archive(id).catch(deps.failed);
      }
    },
    async dispose() {
      await Promise.all([...active.keys()].map((id) => retire(id, false)));
    },
  };
}
