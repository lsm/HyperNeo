import type { NeoWork } from '@hyperneo/shared/types/neo-context';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { WorkRef } from '../drivers/types.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import {
  type DriverSent,
  isDriverReplyComplete,
  messageOpening,
  readDriverLanded,
  readDriverLive,
  readDriverSettlement,
} from './driver-work.ts';

type DriverLive = NonNullable<ReturnType<typeof readDriverLive>>;
type DriverSettled = NonNullable<ReturnType<typeof readDriverSettlement>>;

export interface NeoDriverSettleEvidence {
  startedAt: number | null;
  sent: DriverSent | null;
  outcome: OperationOutcome;
  continuing: boolean;
  now: number;
}

interface NeoDriverSettlePlan {
  landed: number | null;
  live: DriverLive | null;
  settled: DriverSettled | null;
}

export interface NeoDriverSettleDeps {
  readStartedAt(workId: string): number | null;
  readSent(workId: string): DriverSent | null;
  isContinuing(workId: string): boolean | Promise<boolean>;
  readStatus(
    work: NeoWork,
    ref: WorkRef,
    since: number | null,
    receipt?: DriverSent['receipt']
  ): Promise<OperationOutcome>;
  recordProgress(
    workId: string,
    ref: WorkRef,
    landed: number | null,
    outcome: OperationOutcome,
    now: number
  ): boolean | Promise<boolean>;
  notifyChanged(): void;
  noteUnsettled(work: NeoWork, ref: WorkRef, outcome: OperationOutcome): Promise<void>;
  forgetActivity(workId: string): void;
  transition(
    work: NeoWork,
    settled: DriverSettled,
    live: DriverLive | null
  ): NeoWork | null | Promise<NeoWork | null>;
  anchorFollow(workId: string, at: number): void;
  returnReport(work: NeoWork): Promise<void>;
}

export function planNeoDriverSettlement(
  work: NeoWork,
  evidence: NeoDriverSettleEvidence
): NeoDriverSettlePlan {
  const { startedAt, sent, outcome } = evidence;
  const landed = startedAt === null ? readDriverLanded(outcome, sent) : null;
  return {
    landed,
    live: readDriverLive(outcome),
    settled:
      landed === null || isDriverReplyComplete(outcome, sent?.receipt)
        ? readDriverSettlement(
            work,
            outcome,
            evidence.now,
            startedAt,
            evidence.continuing,
            sent?.opening ?? (messageOpening(work.instruction) || null),
            sent?.receipt
          )
        : null,
  };
}

export function requireNeoDriverSettled(
  plan: NeoDriverSettlePlan
): { value: DriverSettled } | { reason: 'unsettled' } {
  return plan.settled ? { value: plan.settled } : { reason: 'unsettled' };
}

async function readNeoDriverSettleEvidence(
  deps: NeoDriverSettleDeps,
  work: NeoWork,
  ref: WorkRef
): Promise<NeoDriverSettleEvidence> {
  const startedAt = deps.readStartedAt(work.id);
  const sent = deps.readSent(work.id);
  const outcome = await deps.readStatus(work, ref, sent?.inputBefore ?? startedAt, sent?.receipt);
  return {
    startedAt,
    sent,
    outcome,
    continuing: await deps.isContinuing(work.id),
    now: Date.now(),
  };
}

async function recordNeoDriverProgress(
  deps: NeoDriverSettleDeps,
  work: NeoWork,
  ref: WorkRef,
  evidence: NeoDriverSettleEvidence,
  plan: NeoDriverSettlePlan
): Promise<void> {
  const changed = await deps.recordProgress(
    work.id,
    ref,
    plan.landed,
    evidence.outcome,
    evidence.now
  );
  if (changed) deps.notifyChanged();
}

async function noteUnsettledNeoDriverWork(
  deps: NeoDriverSettleDeps,
  work: NeoWork,
  ref: WorkRef,
  evidence: NeoDriverSettleEvidence,
  plan: NeoDriverSettlePlan
): Promise<void> {
  if (!plan.settled) await deps.noteUnsettled(work, ref, evidence.outcome);
}

async function transitionSettledNeoDriverWork(
  deps: NeoDriverSettleDeps,
  work: NeoWork,
  settled: DriverSettled,
  plan: NeoDriverSettlePlan
): Promise<{ work: NeoWork | null }> {
  deps.forgetActivity(work.id);
  return { work: await deps.transition(work, settled, plan.live) };
}

async function returnSettledNeoDriverWork(
  deps: NeoDriverSettleDeps,
  plan: NeoDriverSettlePlan,
  done: { work: NeoWork | null }
): Promise<void> {
  if (!done.work) return;
  if (plan.live) deps.anchorFollow(done.work.id, plan.live.lastActivityAt);
  await deps.returnReport(done.work);
}

export const settleNeoDriverWork = (superpipe({})('neo.driver-work.settle') as PipelineAPI)
  .input(['deps', 'work', 'ref'])
  .pipe(readNeoDriverSettleEvidence, ['deps', 'work', 'ref'], 'evidence')
  .pipe(planNeoDriverSettlement, ['work', 'evidence'], 'plan')
  .pipe(recordNeoDriverProgress, ['deps', 'work', 'ref', 'evidence', 'plan'])
  .pipe(noteUnsettledNeoDriverWork, ['deps', 'work', 'ref', 'evidence', 'plan'])
  .pipe(requireNeoDriverSettled, 'plan', 'result:settled')
  .pipe(transitionSettledNeoDriverWork, ['deps', 'work', 'settled', 'plan'], 'done')
  .pipe(returnSettledNeoDriverWork, ['deps', 'plan', 'done'])
  .endAsync('settled') as (
  deps: NeoDriverSettleDeps,
  work: NeoWork,
  ref: WorkRef
) => Promise<DriverSettled | 'unsettled'>;
