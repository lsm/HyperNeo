import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';

const RETRY_TOOLS = new Set(['click', 'press_key']);
const BUSY = new Set(['desktop_queued', 'desktop_busy', 'window_busy']);
const WAIT_MS = 1000;
const Escalation = z.object({
  effect: z.literal('refused'),
  escalation: z.union([
    z.object({ target: z.literal('foreground') }),
    z.object({ recommended: z.literal('foreground') }),
  ]),
});

export type ApprovedAttempt = {
  decision: 'allowed' | 'refused';
  reason?: string | null;
  dispatched: boolean;
  structuredContent?: unknown;
};

function unsent(tool: string, attempt: ApprovedAttempt) {
  if (!RETRY_TOOLS.has(tool)) return { reason: 'tool_not_retried' };
  return attempt.dispatched === false ? { value: attempt } : { reason: 'input_may_have_happened' };
}

function passingCause(attempt: ApprovedAttempt) {
  const { decision, reason, structuredContent } = attempt;
  if (decision === 'refused' && reason && BUSY.has(reason)) return { value: 'busy' };
  if (decision === 'refused' && reason === 'stale_revision') return { value: 'stale' };
  if (Escalation.safeParse(structuredContent).success) return { value: 'not_in_front' };
  return { reason: 'not_passing' };
}

function waitWithinLifetime(cause: string, staleRetried: boolean, expiresAt: number, now: number) {
  if (cause === 'stale') return staleRetried ? { reason: 'stale_again' } : { value: 0 };
  return now < expiresAt ? { value: WAIT_MS } : { reason: 'approval_expired' };
}

export const decideApprovedRetry = (superpipe({})('desktop.decideApprovedRetry') as PipelineAPI)
  .input(['tool', 'attempt', 'staleRetried', 'expiresAt', 'now'])
  .pipe(unsent, ['tool', 'attempt'], 'result:retry')
  .pipe(passingCause, 'attempt', 'result:retry')
  .pipe(waitWithinLifetime, ['retry', 'staleRetried', 'expiresAt', 'now'], 'result:retry')
  .end('retry') as (
  tool: string,
  attempt: ApprovedAttempt,
  staleRetried: boolean,
  expiresAt: number,
  now: number
) => number | string;
