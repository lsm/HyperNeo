import type { NeoQuestionActionSnapshot } from '@hyperneo/shared/types/neo-ask';
import type { WorkerAction } from '../desktop/worker-action.ts';
import type { NeoAttentionEvent } from '../neo/attention/decide.ts';

const STEP = 20 * 60_000;

export interface StagedWorkerQuestion {
  kind: 'question' | 'blocked';
  title: string;
  options: string[];
  language: 'en' | 'zh-Hans';
  report: string;
  action?: WorkerAction;
  snapshot?: NeoQuestionActionSnapshot;
  fromTurn?: true;
  answerInApp?: true;
}

export type FollowThroughIncident = {
  stallReminder?: {
    since: number;
    delivered: { id: string; at: number }[];
    pending?: string;
    sessionId?: string;
  };
  turnQuestion?: string;
  turnQuestionWait?: number;
  turnQuestionWake?: NeoAttentionEvent;
  turnQuestionCard?: { questionId: string; cardId: string };
  workerQuestion?: StagedWorkerQuestion;
  blockerReport?: {
    id: string;
    dispatchId: string;
    at: number;
    triagedAt?: number;
    remindedAt?: number;
  };
  unreachableToldAt?: number;
  since: number;
  nudges: number;
  at?: number;
  redispatched?: boolean;
  live?: string;
  liveSince?: number;
};

export type TurnQuestionStage = {
  id: string;
  wait: number;
  question: StagedWorkerQuestion | undefined;
};

export function turnQuestionStage(
  incident: FollowThroughIncident | null
): TurnQuestionStage | null {
  return incident?.turnQuestion && incident.turnQuestionWait !== undefined
    ? {
        id: incident.turnQuestion,
        wait: incident.turnQuestionWait,
        question: incident.workerQuestion,
      }
    : null;
}

export function mayRedispatch(running: number, lastMovedAt: number, now: number, limit: number) {
  return running < limit && now - lastMovedAt >= 60_000;
}

export function preserveFollowThroughStatus(
  incident: FollowThroughIncident,
  prior: FollowThroughIncident | null
): FollowThroughIncident {
  const blockerReport = incident.blockerReport ?? prior?.blockerReport;
  const liveSince =
    incident.liveSince ?? (prior?.live === incident.live ? prior?.liveSince : undefined);
  return {
    ...incident,
    ...(blockerReport ? { blockerReport } : {}),
    ...(liveSince !== undefined ? { liveSince } : {}),
  };
}

function continuesIncident(prior: FollowThroughIncident, since: number) {
  return since <= prior.since || (prior.at !== undefined && since - prior.at < STEP / 2);
}

export function liveTurnQuestionStage(prior: FollowThroughIncident | null) {
  if (prior?.turnQuestionWait === undefined) return {};
  return {
    turnQuestion: prior.turnQuestion,
    turnQuestionWait: prior.turnQuestionWait,
    turnQuestionWake: prior.turnQuestionWake,
    turnQuestionCard: prior.turnQuestionCard,
    workerQuestion: prior.workerQuestion,
  };
}

function planFollowThrough(
  incident: FollowThroughIncident,
  now: number,
  follow: { remind: boolean; redispatch: boolean; move: boolean }
) {
  const due = Math.min(3, Math.floor((now - incident.since) / STEP));
  if (due <= incident.nudges || due < 1) return null;
  if (due < 3) return follow.remind ? { kind: 'remind' as const, nudges: due } : null;
  if (!follow.redispatch || incident.redispatched) return { kind: 'stall' as const, nudges: 3 };
  return follow.move ? { kind: 'redispatch' as const, nudges: 3 } : null;
}

export function advanceFollowThrough(
  prior: FollowThroughIncident | null,
  worker: { since: number; live: string; idle: boolean },
  now: number,
  follow: { remind: boolean; redispatch: boolean; move: boolean }
) {
  const stage = liveTurnQuestionStage(prior);
  const incident =
    prior && continuesIncident(prior, worker.since)
      ? { ...prior, nudges: Math.min(prior.nudges, 2) }
      : {
          ...stage,
          since: worker.since,
          nudges: 0,
          ...(prior?.redispatched ? { redispatched: true } : {}),
        };
  const plan = worker.idle ? planFollowThrough(incident, now, follow) : null;
  const next: FollowThroughIncident =
    plan?.kind === 'redispatch'
      ? { ...stage, since: now, nudges: 0, redispatched: true }
      : {
          ...incident,
          live: worker.live,
          nudges: plan?.nudges ?? incident.nudges,
          ...(plan ? { at: now } : {}),
        };
  return { incident, plan, next };
}
