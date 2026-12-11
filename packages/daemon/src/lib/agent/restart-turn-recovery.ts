import superpipe, { type PipelineAPI } from 'superpipe';

export const RESTART_RECOVERY_PREFIX = 'restart-recovery:';

export const RESTART_RECOVERY_NOTE =
  'The daemon restarted while you were working on the request above, so that turn was cut off. Your earlier tool results are real. Continue from where you left off without repeating steps that already finished.';

export interface RestartRecoveryEvidence {
  promptUuid: string;
  workedAfter: boolean;
  unreadUuids: string[];
}

export interface RestartRecoveryDeps {
  isClosed(sessionId: string): boolean;
  readEvidence(
    sessionId: string
  ): RestartRecoveryEvidence | null | Promise<RestartRecoveryEvidence | null>;
  hasActiveDelivery(sessionId: string, uuid: string): boolean;
  resend(sessionId: string, uuid: string, enqueueDelivery: boolean): Promise<boolean>;
  sendNote(sessionId: string, promptUuid: string): Promise<boolean>;
}

export type RestartRecoveryPlan =
  | {
      kind: 'resend';
      sessionId: string;
      prompts: Array<{ uuid: string; enqueueDelivery: boolean }>;
    }
  | { kind: 'continue'; sessionId: string; promptUuid: string }
  | { kind: 'skip'; sessionId: string; reason: 'no_prompt' | 'closed' };

export function planRestartRecovery(
  sessionId: string,
  found: { closed: boolean; evidence: RestartRecoveryEvidence | null; activeUuids: string[] }
): RestartRecoveryPlan {
  const { closed, evidence, activeUuids } = found;
  if (closed) return { kind: 'skip', sessionId, reason: 'closed' };
  if (!evidence) return { kind: 'skip', sessionId, reason: 'no_prompt' };
  const { promptUuid, workedAfter, unreadUuids } = evidence;
  if (unreadUuids.length === 0 && workedAfter) return { kind: 'continue', sessionId, promptUuid };
  const uuids = unreadUuids.length > 0 ? unreadUuids : [promptUuid];
  return {
    kind: 'resend',
    sessionId,
    prompts: uuids.map((uuid) => ({ uuid, enqueueDelivery: !activeUuids.includes(uuid) })),
  };
}

async function readRecoveryEvidence(sessionId: string, deps: RestartRecoveryDeps) {
  const evidence = await deps.readEvidence(sessionId);
  return {
    closed: deps.isClosed(sessionId),
    evidence,
    activeUuids: evidence
      ? [evidence.promptUuid, ...evidence.unreadUuids].filter((uuid) =>
          deps.hasActiveDelivery(sessionId, uuid)
        )
      : [],
  };
}

export type RestartRecoveryResult = RestartRecoveryPlan & { resumed: boolean };

async function applyRecoveryPlan(
  plan: RestartRecoveryPlan,
  deps: RestartRecoveryDeps
): Promise<RestartRecoveryResult> {
  if (plan.kind === 'resend') {
    let resumed = false;
    for (const { uuid, enqueueDelivery } of plan.prompts)
      resumed = (await deps.resend(plan.sessionId, uuid, enqueueDelivery)) || resumed;
    return { ...plan, resumed };
  }
  if (plan.kind === 'continue')
    return { ...plan, resumed: await deps.sendNote(plan.sessionId, plan.promptUuid) };
  return { ...plan, resumed: false };
}

const recoverCutTurn = (superpipe({})('recover-restart-cut-turn') as PipelineAPI)
  .input(['sessionId', 'deps'])
  .pipe(readRecoveryEvidence, ['sessionId', 'deps'], 'found')
  .pipe(planRestartRecovery, ['sessionId', 'found'], 'plan')
  .pipe(applyRecoveryPlan, ['plan', 'deps'], 'result')
  .endAsync('result') as (
  sessionId: string,
  deps: RestartRecoveryDeps
) => Promise<RestartRecoveryResult>;

export async function recoverRestartCutTurns(
  sessionIds: readonly string[],
  deps: RestartRecoveryDeps
): Promise<RestartRecoveryResult[]> {
  const results: RestartRecoveryResult[] = [];
  for (const sessionId of sessionIds) results.push(await recoverCutTurn(sessionId, deps));
  return results;
}
