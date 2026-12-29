import { mkdir, realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  ANTIGRAVITY_DESKTOP_UNAVAILABLE,
  type AntigravityDesktopEndpoint,
  callAntigravityDesktop,
  readAntigravityDesktopEndpoint,
} from './antigravity-desktop-channel.ts';
import type { AntigravityDesktopSession } from './antigravity-desktop-discovery.ts';
import { selectLocalStartFolder, workerOpeningMessage } from './start-folder.ts';
import { workStartPreparation } from './start-preparation.ts';
import type {
  Result,
  StartRequest,
  WorkAdapter,
  WorkDelivery,
  WorkRef,
  WorkStarted,
  WorkSummary,
} from './types.ts';
import { reject } from './work-operations.ts';
import { fileExists } from './file-presence.ts';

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
export const AntigravityDesktopRuns = z.object({
  trajectorySummaries: z
    .record(
      z.string(),
      z.looseObject({
        status: z.string(),
        annotations: z.record(z.string(), z.unknown()).default({}),
      })
    )
    .default({}),
});
const Accepted = z.looseObject({});
const Started = z.object({ cascadeId: AntigravityDesktopId });
const DefaultModel = z.object({
  defaultOverrideModelConfig: z.object({ modelOrAlias: z.object({ model: z.string().min(1) }) }),
});
const INTERACTIVE = {
  source: 'CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE',
  trajectoryType: 'CORTEX_TRAJECTORY_TYPE_INTERACTIVE_CASCADE',
};
const IDLE = 'CASCADE_RUN_STATUS_IDLE';
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
const PLANNER_STEP = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
const ERROR_STEP = 'CORTEX_STEP_TYPE_ERROR_MESSAGE';
const CONFIRM_MS = 5_000;
const CATALOG_MS = 20_000;
const ARCHIVED_READ_MS = 1_000;
const UNCERTAIN_STOP =
  'Antigravity Desktop took the stop, but the turn has not visibly ended. Check it in the app before stopping again.';
const OUTSTANDING_MS = 10 * 60_000;
const POLL_MS = 250;

export async function readAntigravityDesktopArchived(
  homeDir: string
): Promise<ReadonlySet<string>> {
  const endpoint = await readAntigravityDesktopEndpoint(homeDir);
  const runs = endpoint
    ? await callAntigravityDesktop(
        endpoint,
        'GetAllCascadeTrajectories',
        {},
        AntigravityDesktopRuns,
        ARCHIVED_READ_MS
      )
    : undefined;
  return new Set(
    runs?.ok
      ? Object.entries(runs.value.trajectorySummaries)
          .filter(([, summary]) => summary.annotations.archived === true)
          .map(([id]) => id)
      : []
  );
}

type Deps = {
  homeDir: string;
  machine: string;
  find: (id: string) => Promise<AntigravityDesktopSession | undefined>;
  summarize: (session: AntigravityDesktopSession) => WorkSummary;
  connect?: () => Promise<AntigravityDesktopEndpoint | null>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

export function createAntigravityDesktopControl(
  deps: Deps
): Required<Pick<WorkAdapter, 'send' | 'stop' | 'start' | 'rename' | 'archive'>> {
  const connect = deps.connect ?? (() => readAntigravityDesktopEndpoint(deps.homeDir));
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
    start,
    rename: async (ref, title) => {
      const found = await target(ref.id);
      if (!found.ok) return found;
      const named = await annotate(found.value, ref.id, { title });
      return named.ok ? { ok: true, value: { renamed: true, title } } : named;
    },
    archive: async (ref, admit) => {
      const found = await target(ref.id);
      if (!found.ok) return found;
      const denied = await admit();
      if (denied) return denied;
      const runs = await callAntigravityDesktop(
        found.value,
        'GetAllCascadeTrajectories',
        {},
        AntigravityDesktopRuns
      );
      if (!runs.ok) return { ...runs, notSent: true };
      if (runs.value.trajectorySummaries[ref.id]?.annotations.archived === true)
        return { ok: true, value: { archived: false } };
      const archived = await annotate(found.value, ref.id, { archived: true });
      return archived.ok ? { ok: true, value: { archived: true } } : archived;
    },
  };

  async function annotate(
    endpoint: AntigravityDesktopEndpoint,
    id: string,
    annotations: { title: string } | { archived: true }
  ): Promise<Result<true>> {
    const updated = await callAntigravityDesktop(
      endpoint,
      'UpdateConversationAnnotations',
      { cascadeId: id, annotations, mergeAnnotations: true },
      Accepted
    );
    if (!updated.ok) return updated;
    const deadline = now() + CONFIRM_MS;
    for (;;) {
      const runs = await callAntigravityDesktop(
        endpoint,
        'GetAllCascadeTrajectories',
        {},
        AntigravityDesktopRuns
      );
      const shown = runs.ok ? runs.value.trajectorySummaries[id]?.annotations : undefined;
      if (shown && Object.entries(annotations).every(([key, value]) => shown[key] === value))
        return { ok: true, value: true };
      if (now() >= deadline)
        return runs.ok
          ? reject(
              'unreachable',
              'Antigravity Desktop took the change but does not show it. Check the conversation in the app.'
            )
          : runs;
      await wait(POLL_MS);
    }
  }

  async function start(request: StartRequest): Promise<Result<WorkStarted>> {
    const prepared = workStartPreparation.admit(request.preparation, false);
    if ('reason' in prepared) return { ...prepared.reason, notSent: true };
    if (
      request.model !== undefined ||
      request.effort !== undefined ||
      request.provider !== undefined
    )
      return reject(
        'unsupported',
        'Antigravity Desktop starts with the model chosen in the app. Start without a provider, model or effort.',
        true
      );
    const path = await selectLocalStartFolder(
      request,
      {
        machine: deps.machine,
        homeDir: deps.homeDir,
        folderExists: fileExists,
        makeFolder: (folder) => mkdir(folder),
      },
      'Antigravity Desktop needs a local folder.'
    );
    if ('reason' in path) return { ...path.reason, notSent: true };
    if (!(await stat(path.value)).isDirectory())
      return reject('invalid_place', 'Antigravity Desktop needs a directory.', true);
    const folder = await realpath(path.value);
    const endpoint = await connect();
    if (!endpoint) return reject('unreachable', ANTIGRAVITY_DESKTOP_UNAVAILABLE, true);
    const models = await callAntigravityDesktop(
      endpoint,
      'GetCascadeModelConfigData',
      {},
      DefaultModel
    );
    if (!models.ok) return { ...models, notSent: true };
    const { model } = models.value.defaultOverrideModelConfig.modelOrAlias;
    const opening = await workerOpeningMessage(request, folder);
    const started = await callAntigravityDesktop(
      endpoint,
      'StartCascade',
      { items: [], workspaceUris: [pathToFileURL(folder).href], ...INTERACTIVE },
      Started
    );
    if (!started.ok)
      return started.notSent
        ? started
        : {
            ...started,
            detail: `${started.detail} A conversation may exist anyway. Check Antigravity Desktop before starting again.`,
          };
    const id = started.value.cascadeId;
    const title = request.sessionTitle ?? request.title;
    const named = await annotate(endpoint, id, { title });
    if (!named.ok)
      return reject(
        'unreachable',
        `Antigravity Desktop created conversation ${id} but did not confirm its title. No message was sent. Do not start again.`
      );
    const cascadeConfig = { plannerConfig: { conversational: {}, requestedModel: { model } } };
    const sent = await exclusive(id, () => deliver(endpoint, id, opening, cascadeConfig));
    if (!sent.ok)
      return {
        ...sent,
        notSent: undefined,
        detail: `Antigravity Desktop created conversation ${id} but did not take the first message: ${sent.detail} Do not start again; send to that conversation instead.`,
      };
    const deadline = now() + CATALOG_MS;
    let listed = await deps.find(id);
    while (listed?.id !== id && now() < deadline) {
      await wait(POLL_MS);
      listed = await deps.find(id);
    }
    if (listed?.id !== id)
      return reject(
        'unreachable',
        `Antigravity Desktop created conversation ${id} and took the first message, but its conversation list does not show it yet. Do not start again; check the app.`
      );
    return {
      ok: true,
      value: {
        ...deps.summarize(listed),
        title,
        receipt: sent.value.receipt,
        delivery: sent.value,
      },
    };
  }

  async function target(id: string): Promise<Result<AntigravityDesktopEndpoint>> {
    const session = AntigravityDesktopId.safeParse(id).success ? await deps.find(id) : undefined;
    if (session?.id !== id)
      return reject('not_found', 'Antigravity Desktop conversation not found.', true);
    const endpoint = await connect();
    if (!endpoint) return reject('unreachable', ANTIGRAVITY_DESKTOP_UNAVAILABLE, true);
    return { ok: true, value: endpoint };
  }

  async function stop(ref: WorkRef): Promise<Result<{ stopped: boolean }>> {
    const found = await target(ref.id);
    if (!found.ok) return found;
    const endpoint = found.value;
    const steps = () =>
      callAntigravityDesktop(endpoint, 'GetCascadeTrajectorySteps', { cascadeId: ref.id }, Steps);
    const status = () =>
      callAntigravityDesktop(endpoint, 'GetAllCascadeTrajectories', {}, AntigravityDesktopRuns);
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
    return found.ok ? deliver(found.value, ref.id, message) : found;
  }

  async function deliver(
    endpoint: AntigravityDesktopEndpoint,
    id: string,
    message: string,
    cascadeConfig?: object
  ): Promise<Result<WorkDelivery>> {
    const steps = () =>
      callAntigravityDesktop(endpoint, 'GetCascadeTrajectorySteps', { cascadeId: id }, Steps);
    const before = await steps();
    if (!before.ok) return { ...before, notSent: true };
    const has = (inputId: string, list: typeof before.value.steps) =>
      list.some(
        (step) =>
          step.type === 'CORTEX_STEP_TYPE_USER_INPUT' && step.userInput?.clientMessageId === inputId
      );
    const earlier = outstanding.get(id);
    if (earlier && (has(earlier.inputId, before.value.steps) || now() >= earlier.until))
      outstanding.delete(id);
    else if (earlier)
      return reject(
        'busy',
        'An earlier message to this Antigravity Desktop conversation is unconfirmed and may still arrive. Check the conversation in the app before sending again.',
        true
      );
    const runs = await callAntigravityDesktop(
      endpoint,
      'GetAllCascadeTrajectories',
      {},
      AntigravityDesktopRuns
    );
    if (!runs.ok) return { ...runs, notSent: true };
    if (runs.value.trajectorySummaries[id]?.annotations.archived === true)
      return reject(
        'not_open',
        'This Antigravity Desktop conversation is archived. Unarchive it in the app or start a new one.',
        true
      );
    if (
      runs.value.trajectorySummaries[id]?.status !== IDLE ||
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
      { cascadeId: id, items: [{ text: message }], clientMessageId, cascadeConfig },
      Accepted
    );
    const receipt = { executionId: id, inputId: clientMessageId };
    if (!sent.ok && sent.notSent) return { ...sent, clientMessageId };
    const unconfirmed = () => {
      outstanding.set(id, { inputId: clientMessageId, until: now() + OUTSTANDING_MS });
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
