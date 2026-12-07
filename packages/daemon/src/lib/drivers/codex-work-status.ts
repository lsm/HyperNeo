import type { CodexThreadFacts } from './codex-live-requests.ts';
import type { Rejected, Result, WorkDetail, WorkStatus } from './types.ts';
import { reject } from './work-operations.ts';

export type CodexRolloutTurn =
  | { state: 'open'; turnId: string }
  | { state: 'closed' }
  | { state: 'unknown' };

export type CodexStatusDecision =
  | { outcome: Result<WorkDetail> }
  | { busy: { rolloutTurn?: string } };

function liveCodexStatus(
  rollout: CodexRolloutTurn,
  facts: CodexThreadFacts
): WorkStatus | 'busy' | undefined {
  if (rollout.state === 'closed') return undefined;
  const live = facts.live;
  const settled = live?.settled && !facts.reconciling ? live : undefined;
  if (rollout.state === 'unknown') {
    if (!settled) return 'busy';
    if (!settled.active) return 'done';
    return settled.waiting ? 'needs_you' : 'running';
  }
  if (facts.terminal.has(rollout.turnId)) return 'done';
  if (settled?.turnId !== rollout.turnId) return 'busy';
  return settled.waiting ? 'needs_you' : 'running';
}

const GENERIC_WAIT = 'Codex is waiting for you in the app.';

function codexWaitDetail(
  rollout: CodexRolloutTurn,
  facts: CodexThreadFacts
): Pick<WorkDetail, 'waitingFor' | 'turnQuestion'> {
  const turnId = rollout.state === 'open' ? rollout.turnId : facts.live?.turnId;
  const prompt = facts.prompts.findLast((entry) => entry.turnId === turnId);
  const waitingFor = (prompt?.text ?? GENERIC_WAIT).slice(0, 200);
  const boundary = facts.waitBoundary;
  if (!boundary || boundary.turnId !== turnId || boundary.at === undefined) return { waitingFor };
  return {
    waitingFor,
    turnQuestion: {
      id: `codex-wait:${boundary.turnId}`,
      at: boundary.at,
      wait: boundary.wait,
      text: GENERIC_WAIT,
      actions: [],
      answerInApp: true,
    },
  };
}

export function decideCodexStatus(
  outcome: Result<WorkDetail>,
  rollout: CodexRolloutTurn,
  facts: CodexThreadFacts,
  compacting: boolean
): CodexStatusDecision {
  if (!outcome.ok || outcome.value.archived) return { outcome };
  const live = liveCodexStatus(rollout, facts);
  if (live === 'busy')
    return { busy: rollout.state === 'open' ? { rolloutTurn: rollout.turnId } : {} };
  const status = live ?? outcome.value.status;
  const reported = compacting && (status === 'running' || status === 'done') ? 'running' : status;
  const wait = live === 'needs_you' ? codexWaitDetail(rollout, facts) : {};
  return { outcome: { ok: true, value: { ...outcome.value, status: reported, ...wait } } };
}

export function admitCodexStatus(
  decision: CodexStatusDecision
): { value: Result<WorkDetail> } | { reason: Rejected } {
  return 'busy' in decision
    ? { reason: reject('busy', 'The Codex thread state is being confirmed; read it again.') }
    : { value: decision.outcome };
}

export function listedCodexStatus(base: WorkStatus, facts: CodexThreadFacts): WorkStatus {
  if (base === 'stopped') return base;
  if (facts.reconciling) return 'running';
  return facts.live?.settled && facts.live.waiting ? 'needs_you' : base;
}

export function createCodexListing() {
  const published = new Map<string, { status: WorkStatus; lastActivityAt: number; wait: number }>();
  return {
    publish(threadId: string, status: WorkStatus, threadTime: number, wait = 0) {
      const last = published.get(threadId);
      const bumped =
        last && (last.status !== status || last.wait !== wait)
          ? last.lastActivityAt + 1
          : last?.lastActivityAt;
      const next = { status, lastActivityAt: Math.max(threadTime, bumped ?? threadTime) };
      published.set(threadId, { ...next, wait });
      return next;
    },
  };
}
