import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoPackStuck } from '../pack-contract.ts';
import type { NeoLivePlanGap, PlanCheckAttention } from '../todo-follow-up.ts';

type Step = Pick<NeoTodo, 'state'> & { blockedBy?: NeoTodo['blockedBy'] };

export type NeoStepFacts = {
  todo: Step &
    Pick<NeoTodo, 'createdAt' | 'approvedAt' | 'startedAt' | 'finishedAt'> &
    Partial<Pick<NeoTodo, 'check' | 'instruction' | 'wait' | 'planCheck'>>;
  covered: boolean;
  held: boolean;
  prerequisites: readonly (Step & Pick<NeoTodo, 'finishedAt'> & { failedAt?: number | null })[];
  answerPending: boolean;
  failedAt: number | null;
  worker: {
    status: 'running' | 'queued' | 'idle' | 'unknown';
    since: number;
    runningAt?: number;
  } | null;
  target: boolean;
  packWaiting: boolean;
  packStuck?: NeoPackStuck;
  planAttention?: NeoLivePlanGap | PlanCheckAttention | 'signoff_open' | 'breakdown' | null;
  start: 'held' | 'ready' | null;
  now: number;
};

export type NeoStepReason =
  | 'failed'
  | 'prerequisite_gone'
  | 'no_worker'
  | 'work_missing'
  | NeoLivePlanGap
  | Exclude<PlanCheckAttention, 'plan_check_running'>
  | NeoAttentionBlocker
  | 'idle_worker'
  | 'pack_stuck'
  | 'wait_failed'
  | 'wait_review';

const ATTENTION_BLOCKERS = ['environment', 'stalled', 'worktree', 'worker', 'check'] as const;
type NeoAttentionBlocker = (typeof ATTENTION_BLOCKERS)[number];

export type NeoStepOwner =
  | { owner: 'human' | 'nobody' | 'prerequisite' | 'daemon' | 'worker' | 'pack' }
  | { owner: 'neo'; reason: NeoStepReason; since: number; detail?: string };

const failed = (todo: Step) => todo.state === 'blocked' && todo.blockedBy === 'failure';
const finished = (todo: Step) => todo.state === 'done';
const latest = (...times: (number | null | undefined)[]) =>
  Math.max(...times.map((time) => time ?? 0));

export function hasActiveWorker(todo: NeoStepFacts['todo'], worker: NeoStepFacts['worker']) {
  if (todo.blockedBy !== 'waiting') return worker?.status === 'running';
  return !!todo.wait && worker?.runningAt !== undefined && worker.runningAt > todo.wait.since;
}

export function nextStepOwner(facts: NeoStepFacts): NeoStepOwner {
  const { todo, prerequisites, worker, planAttention } = facts;
  const began = latest(todo.createdAt, todo.approvedAt, todo.startedAt, todo.finishedAt);
  const neo = (reason: NeoStepReason, since: number, detail?: string): NeoStepOwner => ({
    owner: 'neo',
    reason,
    since,
    ...(detail && { detail }),
  });
  if (facts.covered) return { owner: 'human' };
  if (facts.held) return { owner: 'nobody' };
  if (todo.blockedBy === 'waiting') {
    const wait = todo.wait;
    if (hasActiveWorker(todo, worker)) return { owner: 'worker' };
    if (wait?.failed) return neo('wait_failed', wait.failed.at);
    if (wait?.reviewAt !== undefined && facts.now >= wait.reviewAt)
      return wait.until || wait.probe ? neo('wait_review', wait.reviewAt) : { owner: 'daemon' };
    if (facts.packStuck && worker?.status !== 'running' && worker?.status !== 'queued')
      return neo('pack_stuck', facts.packStuck.since, facts.packStuck.detail);
    return wait?.probe ? { owner: 'daemon' } : { owner: 'nobody' };
  }
  if (failed(todo)) return neo('failed', facts.failedAt ?? latest(began, worker?.since));
  const gone = prerequisites.filter((item) => item.state === 'removed' || failed(item));
  if (gone.length)
    return neo(
      'prerequisite_gone',
      latest(began, ...gone.map((item) => item.failedAt ?? item.finishedAt))
    );
  if (prerequisites.some((item) => !finished(item))) return { owner: 'prerequisite' };
  if (facts.answerPending) return { owner: 'daemon' };
  if (planAttention === 'plan_check_running') return { owner: 'daemon' };
  if (planAttention === 'plan_check_failed' || planAttention === 'plan_check_silent')
    return neo(
      planAttention,
      todo.planCheck && 'attempt' in todo.planCheck ? (todo.planCheck.attempt.at ?? began) : began
    );
  if (worker?.status === 'unknown') return { owner: 'daemon' };
  if (worker?.status === 'running' || worker?.status === 'queued') return { owner: 'worker' };
  if (planAttention === 'signoff_open') return { owner: 'human' };
  if (planAttention === 'breakdown') return { owner: 'daemon' };
  const readyAt = latest(began, worker?.since, ...prerequisites.map((item) => item.finishedAt));
  const pack = (): NeoStepOwner =>
    facts.packStuck
      ? neo('pack_stuck', facts.packStuck.since, facts.packStuck.detail)
      : { owner: 'pack' };
  const noWorker = (): NeoStepOwner =>
    planAttention && facts.packWaiting ? pack() : neo(planAttention ?? 'no_worker', readyAt);
  if (!todo.instruction?.trim()) return neo('work_missing', readyAt);
  if (!facts.target) return noWorker();
  const blocker = ATTENTION_BLOCKERS.find((item) => item === todo.blockedBy);
  if (todo.state === 'blocked' && blocker) return neo(blocker, readyAt);
  if (facts.packWaiting) return pack();
  if (worker) return neo('idle_worker', worker.since);
  if (facts.start || todo.state === 'doing') return { owner: 'daemon' };
  return noWorker();
}
