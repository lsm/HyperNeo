import { generateUUID, type Provider } from '@hyperneo/shared';
import { fillPrompt, GOAL_ROUND } from '@hyperneo/prompts';
import type { GoalRoundRepository } from '../../storage/repositories/goal-round-repository.ts';
import type { Job } from '../../storage/repositories/job-queue-repository.ts';
import { renderAddress } from '../mailbox/address.ts';
import type { MailboxHandoffArgs, MailboxHandoffOutcome } from '../mailbox/handoff.ts';
import type { CreateSessionParams } from '../session/session-lifecycle.ts';
import { resolveHyperneoThinking } from '../drivers/start-configuration.ts';
import { GOAL_CONFIRM_CARDS_WIRED, roundPromptUuid } from './goal-round-admit.ts';

export interface GoalRoundStartDeps {
  readonly rounds: GoalRoundRepository;
  readonly sessionExists: (sessionId: string) => boolean;
  readonly workspacePath?: (ownerSessionId: string | null) => string | undefined;
  readonly createSession: (params: CreateSessionParams) => Promise<string>;
  readonly brief: (roundId: string) => Promise<string>;
  readonly handoff: (args: Omit<MailboxHandoffArgs, 'jobQueue'>) => Promise<MailboxHandoffOutcome>;
}

export async function runGoalRoundStart(job: Job, deps: GoalRoundStartDeps) {
  const { roundId } = job.payload as { roundId: string };
  const facts = await deps.rounds.startFacts(roundId);
  if (!facts) return { roundId, skipped: true };
  const { provider, model, effort } = facts.planner;
  const thinkingLevel = resolveHyperneoThinking(effort)?.value;
  if (!deps.sessionExists(roundId))
    await deps.createSession({
      sessionId: roundId,
      title: `Goal round ${facts.round.number} · ${facts.title}`,
      workspacePath: deps.workspacePath?.(facts.ownerSessionId),
      worktreeMode: 'direct',
      config: {
        provider: provider as Provider,
        model,
        ...(thinkingLevel ? { thinkingLevel } : {}),
      },
    });
  await deps.rounds.link(roundId, roundId);
  const content = fillPrompt(GOAL_ROUND, {
    round_id: roundId,
    brief: await deps.brief(roundId),
    met_action: GOAL_CONFIRM_CARDS_WIRED
      ? 'Ask the human to confirm the reading. Complete only with that reading and a citation to their yes.'
      : 'Once all steps have settled, complete the goal with that reading.',
  });
  const address = renderAddress({ kind: 'session', sessionId: roundId });
  const outcome = await deps.handoff({
    to: address,
    origin: address,
    message: {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      inputKind: 'system',
    },
    messageUuid: roundPromptUuid(roundId),
    once: true,
  });
  if (outcome.kind === 'rejected')
    throw new Error(`round prompt handoff rejected: ${outcome.reason}`);
  return { roundId, sessionId: roundId };
}

export async function settleDeadGoalRoundStart(
  job: Job,
  deps: {
    readonly rounds: GoalRoundRepository;
    readonly releaseSession: (sessionId: string) => Promise<void>;
    readonly sessionExists: (sessionId: string) => boolean;
  }
) {
  const { roundId } = job.payload as { roundId: string };
  await deps.rounds.end(roundId, generateUUID(), job.error ?? 'unknown error', Date.now());
  if (deps.sessionExists(roundId)) await deps.releaseSession(roundId);
}

export async function endGoalRound(
  sessionId: string,
  deps: {
    readonly rounds: GoalRoundRepository;
    readonly releaseSession: (sessionId: string) => Promise<void>;
  }
) {
  const roundId = await deps.rounds.openBySession(sessionId);
  if (!roundId) return;
  await deps.rounds.end(roundId, generateUUID(), null, Date.now());
  void deps.releaseSession(sessionId).catch(() => {});
}

export async function endGoalRoundOnFailedPrompt(
  sessionId: string,
  deps: {
    readonly rounds: GoalRoundRepository;
    readonly releaseSession: (sessionId: string) => Promise<void>;
  }
) {
  const roundId = await deps.rounds.openBySession(sessionId);
  if (!roundId || !(await deps.rounds.promptFailed(sessionId, roundId))) return;
  await deps.rounds.end(roundId, generateUUID(), 'its prompt was not delivered', Date.now());
  void deps.releaseSession(sessionId).catch(() => {});
}

export async function endStrandedGoalRounds(deps: {
  readonly rounds: GoalRoundRepository;
  readonly releaseSession: (sessionId: string) => Promise<void>;
  readonly isProcessing: (sessionId: string) => boolean | Promise<boolean>;
}) {
  for (const { sessionId } of await deps.rounds.openLinked())
    if (!(await deps.isProcessing(sessionId))) await endGoalRound(sessionId, deps);
}

export function sessionIdle(processingState: string | undefined): boolean {
  if (!processingState) return true;
  try {
    return (JSON.parse(processingState) as { status?: string }).status === 'idle';
  } catch {
    return false;
  }
}

export async function endGoalRoundWhenIdle(
  sessionId: string,
  deps: {
    readonly rounds: GoalRoundRepository;
    readonly releaseSession: (sessionId: string) => Promise<void>;
    readonly isIdle: (sessionId: string) => boolean | Promise<boolean>;
    readonly settleMs: number;
  }
) {
  if (!(await deps.rounds.openBySession(sessionId))) return;
  await new Promise((resolve) => setTimeout(resolve, deps.settleMs));
  if (await deps.isIdle(sessionId)) await endGoalRound(sessionId, deps);
}
