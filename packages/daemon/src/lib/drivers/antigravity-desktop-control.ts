import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ANTIGRAVITY_DESKTOP_UNAVAILABLE,
  type AntigravityDesktopEndpoint,
  callAntigravityDesktop,
  readAntigravityDesktopEndpoint,
} from './antigravity-desktop-channel.ts';
import type { AntigravityDesktopSession } from './antigravity-desktop-discovery.ts';
import type { Result, WorkAdapter, WorkDelivery, WorkRef } from './types.ts';
import { reject } from './work-operations.ts';

export const AntigravityDesktopId = z.string().regex(/^[\w-]{1,128}$/);
const Steps = z.object({
  steps: z
    .array(
      z.looseObject({
        type: z.string(),
        status: z.string(),
        userInput: z.looseObject({ clientMessageId: z.string().optional() }).optional(),
      })
    )
    .default([]),
});
const Runs = z.object({
  trajectorySummaries: z.record(z.string(), z.looseObject({ status: z.string() })).default({}),
});
const Accepted = z.looseObject({});
const IDLE = 'CASCADE_RUN_STATUS_IDLE';
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
const PLANNER_STEP = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
const ERROR_STEP = 'CORTEX_STEP_TYPE_ERROR_MESSAGE';
const CONFIRM_MS = 5_000;
const UNCERTAIN_STOP =
  'Antigravity Desktop took the stop, but the turn has not visibly ended. Check it in the app before stopping again.';
const OUTSTANDING_MS = 10 * 60_000;
const POLL_MS = 250;

type Deps = {
  homeDir: string;
  find: (id: string) => Promise<AntigravityDesktopSession | undefined>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

export function createAntigravityDesktopControl(
  deps: Deps
): Required<Pick<WorkAdapter, 'send' | 'stop'>> {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const held = new Map<string, Promise<unknown>>();
  const outstanding = new Map<string, { inputId: string; until: number }>();
  const exclusive = <Value>(id: string, work: () => Promise<Value>): Promise<Value> => {
    const turn = (held.get(id) ?? Promise.resolve()).then(work, work);
    const settled = turn.catch(() => undefined);
    held.set(id, settled);
    void settled.then(() => held.get(id) === settled && held.delete(id));
    return turn;
  };
  return {
    send: (ref, message) => exclusive(ref.id, () => send(ref, message)),
    stop: (ref) => exclusive(ref.id, () => stop(ref)),
  };

  async function target(id: string): Promise<Result<AntigravityDesktopEndpoint>> {
    const session = AntigravityDesktopId.safeParse(id).success ? await deps.find(id) : undefined;
    if (session?.id !== id)
      return reject('not_found', 'Antigravity Desktop conversation not found.', true);
    const endpoint = readAntigravityDesktopEndpoint(deps.homeDir);
    if (!endpoint) return reject('unreachable', ANTIGRAVITY_DESKTOP_UNAVAILABLE, true);
    return { ok: true, value: endpoint };
  }

  async function stop(ref: WorkRef): Promise<Result<{ stopped: boolean }>> {
    const found = await target(ref.id);
    if (!found.ok) return found;
    const endpoint = found.value;
    const steps = () =>
      callAntigravityDesktop(endpoint, 'GetCascadeTrajectorySteps', { cascadeId: ref.id }, Steps);
    const status = () => callAntigravityDesktop(endpoint, 'GetAllCascadeTrajectories', {}, Runs);
    const before = await steps();
    if (!before.ok) return { ...before, notSent: true };
    const runs = await status();
    if (!runs.ok) return { ...runs, notSent: true };
    const named = before.value.steps.length - 1;
    const last = before.value.steps[named];
    if (
      runs.value.trajectorySummaries[ref.id]?.status !== RUNNING ||
      last?.type !== PLANNER_STEP ||
      last.status !== 'CORTEX_STEP_STATUS_GENERATING'
    )
      return reject(
        'unreachable',
        'Antigravity Desktop has no running reply HyperNeo can name, so nothing was stopped. Stop the turn in the app.',
        true
      );
    const cancelled = await callAntigravityDesktop(
      endpoint,
      'CancelCascadeInvocation',
      { cascadeId: ref.id },
      Accepted
    );
    if (!cancelled.ok) return cancelled.notSent ? cancelled : reject('unreachable', UNCERTAIN_STOP);
    const deadline = now() + CONFIRM_MS;
    let idle = false;
    do {
      await wait(POLL_MS);
      const current = await status();
      idle = current.ok && current.value.trajectorySummaries[ref.id]?.status === IDLE;
    } while (!idle && now() < deadline);
    const after = idle ? await steps() : undefined;
    if (!after?.ok) return reject('unreachable', UNCERTAIN_STOP);
    if (after.value.steps.length > named + 1)
      return reject(
        'unreachable',
        'Antigravity Desktop started a newer turn around the stop, which the stop may have cancelled. Check the conversation in the app.'
      );
    const outcome = after.value.steps[named]?.status;
    if (outcome === 'CORTEX_STEP_STATUS_CANCELED') return { ok: true, value: { stopped: true } };
    if (outcome === 'CORTEX_STEP_STATUS_DONE') return { ok: true, value: { stopped: false } };
    return reject('unreachable', UNCERTAIN_STOP);
  }

  async function send(ref: WorkRef, message: string): Promise<Result<WorkDelivery>> {
    const found = await target(ref.id);
    if (!found.ok) return found;
    const endpoint = found.value;
    const steps = () =>
      callAntigravityDesktop(endpoint, 'GetCascadeTrajectorySteps', { cascadeId: ref.id }, Steps);
    const before = await steps();
    if (!before.ok) return { ...before, notSent: true };
    const has = (inputId: string, list: typeof before.value.steps) =>
      list.some(
        (step) =>
          step.type === 'CORTEX_STEP_TYPE_USER_INPUT' && step.userInput?.clientMessageId === inputId
      );
    const earlier = outstanding.get(ref.id);
    if (earlier && (has(earlier.inputId, before.value.steps) || now() >= earlier.until))
      outstanding.delete(ref.id);
    else if (earlier)
      return reject(
        'busy',
        'An earlier message to this Antigravity Desktop conversation is unconfirmed and may still arrive. Check the conversation in the app before sending again.',
        true
      );
    const runs = await callAntigravityDesktop(endpoint, 'GetAllCascadeTrajectories', {}, Runs);
    if (!runs.ok) return { ...runs, notSent: true };
    if (
      runs.value.trajectorySummaries[ref.id]?.status !== IDLE ||
      before.value.steps.at(-1)?.type === ERROR_STEP
    )
      return reject(
        'busy',
        'Antigravity Desktop is still working on this conversation. Stop it or wait for the turn to end.',
        true
      );
    const clientMessageId = randomUUID();
    const sent = await callAntigravityDesktop(
      endpoint,
      'SendUserCascadeMessage',
      { cascadeId: ref.id, items: [{ text: message }], clientMessageId },
      Accepted
    );
    const receipt = { executionId: ref.id, inputId: clientMessageId };
    if (!sent.ok && sent.notSent) return { ...sent, clientMessageId };
    const unconfirmed = () => {
      outstanding.set(ref.id, { inputId: clientMessageId, until: now() + OUTSTANDING_MS });
      return {
        ok: true as const,
        value: { delivered: false, unconfirmed: true as const, receipt },
      };
    };
    if (!sent.ok) return unconfirmed();
    const deadline = now() + CONFIRM_MS;
    do {
      await wait(POLL_MS);
      const after = await steps();
      if (after.ok && has(clientMessageId, after.value.steps.slice(before.value.steps.length)))
        return { ok: true, value: { delivered: true, receipt, confirmedAt: now() } };
    } while (now() < deadline);
    return unconfirmed();
  }
}
