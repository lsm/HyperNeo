import type { WorkflowDeliveryRecord } from '../external-events/delivery-types.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { ExternalEventRecord } from '../../../daemon/src/lib/external-events/types.ts';

export interface RestoreIdleSessionTarget {
  workflowRunId: string;
  taskId: string;
  nodeId: string;
  agentName: string;
}

export interface RestoreIdleSessionExecution {
  executionId: string;
  agentSessionId: string;
}

export interface RestoreIdleSessionsDeps {
  listPendingDeliveries: (workflowRunId?: string) => WorkflowDeliveryRecord[];
  getEventRecord: (eventId: string) => ExternalEventRecord | null | undefined;
  isDeliveryInFlight: (deliveryKey: string) => boolean;
  isDeliveryExpired: (createdAt: number, now: number) => boolean;
  getRunSpaceId: (workflowRunId: string) => string | undefined;
  isSpacePaused: (spaceId: string) => boolean;
  getSpaceState: (spaceId: string) => Promise<{ paused: boolean; stopped: boolean } | null>;
  isTargetStillSubscribed: (target: RestoreIdleSessionTarget, topic: string) => boolean;
  isTaskAdmissible: (taskId: string) => boolean;
  findIdleExecutionWithDeadSession: (
    target: RestoreIdleSessionTarget
  ) => RestoreIdleSessionExecution | undefined;
  restoreSession: (target: RestoreIdleSessionTarget) => Promise<void>;
  isExecutionRestorable: (execution: RestoreIdleSessionExecution) => boolean;
  isSessionAdopted: (execution: RestoreIdleSessionExecution) => boolean;
  cancelSession: (sessionId: string) => void;
  isRestoreSuperseded: () => boolean;
}

export type RestoreIdleSessionsOutcome =
  | { action: 'restored'; sessionId: string }
  | { action: 'skipped_inactivation'; sessionId: string }
  | { action: 'skipped_invalidation'; sessionId: string }
  | { action: 'adopted_by_new_owner'; sessionId: string }
  | { action: 'failed' };

interface AdmittingDelivery {
  deliveryKey: string;
  eventId: string;
}

interface RestoreCandidate {
  target: RestoreIdleSessionTarget;
  execution: RestoreIdleSessionExecution;
  deliveries: AdmittingDelivery[];
}

export interface RestoreIdleSessionsCtx {
  workflowRunId?: string;
  deps: RestoreIdleSessionsDeps;
  candidates?: RestoreCandidate[];
  outcomes: RestoreIdleSessionsOutcome[];
}

export async function collectAdmissibleCandidates(
  ctx: RestoreIdleSessionsCtx
): Promise<RestoreIdleSessionsCtx> {
  const candidates: RestoreCandidate[] = [];
  const admittedTargets = new Map<string, RestoreCandidate>();
  const spaceStateById = new Map<string, { paused: boolean; stopped: boolean } | null>();
  const resolveSpaceState = async (
    spaceId: string
  ): Promise<{ paused: boolean; stopped: boolean } | null> => {
    if (!spaceStateById.has(spaceId)) {
      spaceStateById.set(spaceId, await ctx.deps.getSpaceState(spaceId).catch(() => null));
    }
    return spaceStateById.get(spaceId) ?? null;
  };
  for (const delivery of ctx.deps.listPendingDeliveries(ctx.workflowRunId)) {
    const spaceId = ctx.deps.getRunSpaceId(delivery.workflowRunId);
    if (!spaceId || ctx.deps.isSpacePaused(spaceId)) continue;
    if (ctx.deps.isDeliveryInFlight(delivery.deliveryKey)) continue;
    const eventRecord = ctx.deps.getEventRecord(delivery.eventId);
    if (!eventRecord || eventRecord.state !== 'published') continue;
    if (ctx.deps.isDeliveryExpired(eventRecord.createdAt, Date.now())) continue;
    const spaceState = await resolveSpaceState(spaceId);
    if (!spaceState || spaceState.paused || spaceState.stopped) continue;
    const target: RestoreIdleSessionTarget = {
      workflowRunId: delivery.workflowRunId,
      taskId: delivery.taskId,
      nodeId: delivery.nodeId,
      agentName: delivery.agentName,
    };
    if (!ctx.deps.isTargetStillSubscribed(target, eventRecord.event.topic)) continue;
    if (!ctx.deps.isTaskAdmissible(delivery.taskId)) continue;
    const execution = ctx.deps.findIdleExecutionWithDeadSession(target);
    if (!execution) continue;
    const targetKey = `${target.workflowRunId}:${target.nodeId}:${target.agentName}`;
    const admitting = { deliveryKey: delivery.deliveryKey, eventId: delivery.eventId };
    const admitted = admittedTargets.get(targetKey);
    if (admitted) {
      admitted.deliveries.push(admitting);
      continue;
    }
    const candidate = { target, execution, deliveries: [admitting] };
    admittedTargets.set(targetKey, candidate);
    candidates.push(candidate);
  }
  return { ...ctx, candidates };
}

function deliveryStillAdmits(
  deps: RestoreIdleSessionsDeps,
  target: RestoreIdleSessionTarget,
  delivery: AdmittingDelivery,
  pendingKeys: Set<string>
): boolean {
  if (!pendingKeys.has(delivery.deliveryKey)) return false;
  const eventRecord = deps.getEventRecord(delivery.eventId);
  if (!eventRecord || eventRecord.state !== 'published') return false;
  if (deps.isDeliveryExpired(eventRecord.createdAt, Date.now())) return false;
  return deps.isTargetStillSubscribed(target, eventRecord.event.topic);
}

function candidateStillWanted(deps: RestoreIdleSessionsDeps, candidate: RestoreCandidate): boolean {
  const pendingKeys = new Set(
    deps.listPendingDeliveries(candidate.target.workflowRunId).map((d) => d.deliveryKey)
  );
  return candidate.deliveries.some((delivery) =>
    deliveryStillAdmits(deps, candidate.target, delivery, pendingKeys)
  );
}

export async function restoreWithRevalidation(
  ctx: RestoreIdleSessionsCtx
): Promise<RestoreIdleSessionsCtx> {
  const outcomes: RestoreIdleSessionsOutcome[] = [];
  for (const candidate of ctx.candidates ?? []) {
    if (ctx.deps.isRestoreSuperseded()) break;
    const { target, execution } = candidate;
    try {
      await ctx.deps.restoreSession(target);
    } catch {
      outcomes.push({ action: 'failed' });
      continue;
    }
    const executionRestorable = ctx.deps.isExecutionRestorable(execution);
    const spaceId = ctx.deps.getRunSpaceId(target.workflowRunId);
    const spaceState = spaceId ? await ctx.deps.getSpaceState(spaceId).catch(() => null) : null;
    const taskAdmissible = ctx.deps.isTaskAdmissible(target.taskId);
    if (!spaceState || spaceState.paused || spaceState.stopped || !taskAdmissible) {
      ctx.deps.cancelSession(execution.agentSessionId);
      outcomes.push({ action: 'skipped_inactivation', sessionId: execution.agentSessionId });
      continue;
    }
    if (!executionRestorable) {
      if (ctx.deps.isSessionAdopted(execution)) {
        outcomes.push({ action: 'adopted_by_new_owner', sessionId: execution.agentSessionId });
      } else {
        ctx.deps.cancelSession(execution.agentSessionId);
        outcomes.push({ action: 'skipped_invalidation', sessionId: execution.agentSessionId });
      }
      continue;
    }
    if (!candidateStillWanted(ctx.deps, candidate)) {
      ctx.deps.cancelSession(execution.agentSessionId);
      outcomes.push({ action: 'skipped_invalidation', sessionId: execution.agentSessionId });
      continue;
    }
    outcomes.push({ action: 'restored', sessionId: execution.agentSessionId });
  }
  return { ...ctx, outcomes };
}

function hasCandidates(ctx: RestoreIdleSessionsCtx): boolean {
  return (ctx.candidates?.length ?? 0) > 0;
}

const run = (
  superpipe<{ hasCandidates: (ctx: RestoreIdleSessionsCtx) => boolean }>({
    hasCandidates,
  })('restore-idle-sessions') as PipelineAPI
)
  .input(['ctx'])
  .pipe(collectAdmissibleCandidates, 'ctx', 'ctx')
  .pipe('hasCandidates', 'ctx')
  .pipe(restoreWithRevalidation, 'ctx', 'ctx')
  .endAsync('ctx') as (input: RestoreIdleSessionsCtx) => Promise<RestoreIdleSessionsCtx>;

export async function runRestoreIdleSessions(
  deps: RestoreIdleSessionsDeps,
  workflowRunId?: string
): Promise<RestoreIdleSessionsOutcome[]> {
  const ctx = await run({ workflowRunId, deps, outcomes: [] });
  return ctx.outcomes;
}
