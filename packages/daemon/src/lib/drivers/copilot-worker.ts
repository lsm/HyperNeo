import { prepareWorkerOutputs } from '../work-cleanup/output-ownership.ts';
import { WORKER_COMPACTION_TIMEOUT_MS } from './worker-compaction.ts';
import { workInput } from './work-messages.ts';
import {
  skippedDirectories,
  workerWorkEnvironment,
  workerWorkLocationsBrief,
} from '../work-locations.ts';
import type { ModelInfo, SessionEvent as LegacyEvent } from '@github/copilot-sdk';
import {
  CopilotClient as ProtocolFourClient,
  type Model,
  type SessionEvent as CurrentEvent,
} from '@microsoft/copilot-sdk';
import { isAbsolute } from 'node:path';
import { buildSafeProcessEnv } from '../safe-process-env.ts';
import { workStartConfiguration } from './start-configuration.ts';
import { isReplyCommand } from './reply-command-permission.ts';
import type { WorkDelivery } from './types.ts';
import { projectCopilotPrompts } from './copilot-prompts.ts';
import {
  COPILOT_CLI_VERSION,
  copilotCliVersion,
  copilotRuntimeClient,
} from './copilot-runtime-client.ts';
export { COPILOT_CLI_VERSION } from './copilot-runtime-client.ts';
export class CopilotModelUnavailableError extends Error {}
export class CopilotEffortUnavailableError extends Error {}
export class CopilotPermissionModeError extends Error {}
type WorkInputReceipt = NonNullable<WorkDelivery['receipt']>;

type InputState = {
  at?: number;
  text?: string;
  human?: boolean;
  steering?: true;
  endedAt?: number;
  state: 'pending' | 'observed';
  interactionId?: string;
  replyReport: string;
  outcome?: 'done' | 'stopped' | 'failed';
  replyAvailability: 'incomplete' | 'complete';
};
type WorkerState = {
  status: 'queued' | 'running' | 'needs_you' | 'done' | 'failed' | 'stopped' | 'unreachable';
  inputs: Record<string, InputState>;
  prompts?: ReturnType<typeof projectCopilotPrompts>;
};
type Session = Awaited<ReturnType<ReturnType<typeof copilotRuntimeClient>['createSession']>>;
type SessionEvent = LegacyEvent | CurrentEvent;
export interface CopilotWorkerConfig {
  todoId?: string;
  cliPath: string;
  expectedVersion?: string;
  sessionId: string;
  cwd: string;
  stateDirectory: string;
  model: string;
  effort?: string;
  permissionMode?: 'manual' | 'allow-all';
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  resume?: boolean;
  onInput?: (id: string, input: InputState) => void;
  onStatus?: (status: WorkerState['status']) => void;
}

const sendsReply = (request: unknown) =>
  typeof request === 'object' &&
  request !== null &&
  'kind' in request &&
  request.kind === 'shell' &&
  'fullCommandText' in request &&
  typeof request.fullCommandText === 'string' &&
  isReplyCommand(request.fullCommandText);

export function projectCopilotEvent(state: WorkerState, event: SessionEvent): WorkerState {
  const next = structuredClone(state);
  if (!['failed', 'stopped', 'done'].includes(next.status)) {
    const autoApproved =
      event.type === 'permission.requested' && sendsReply(event.data.permissionRequest);
    const prompts = projectCopilotPrompts(next.prompts ?? [], event, autoApproved);
    if (prompts.length) {
      next.prompts = prompts;
      next.status = 'needs_you';
    } else if (next.prompts?.length) {
      delete next.prompts;
      next.status = 'running';
    }
  }
  if (event.agentId) return next;
  switch (event.type) {
    case 'user.message': {
      const { messageId, interactionId } = event.data;
      if (!messageId) break;
      const input = Object.hasOwn(next.inputs, messageId) ? next.inputs[messageId] : undefined;
      if (input?.state === 'observed') break;
      const at = Date.parse(event.timestamp);
      next.inputs = {
        ...next.inputs,
        [messageId]: {
          ...(input ?? { replyReport: '', replyAvailability: 'incomplete' }),
          state: 'observed',
          interactionId,
          ...(event.data.delivery === 'steering' ? { steering: true } : {}),
          at,
          text: workInput(at, event.data.content)?.text ?? '',
          human: input?.human ?? true,
        },
      };
      if (!['failed', 'needs_you', 'stopped'].includes(next.status)) next.status = 'running';
      break;
    }
    case 'assistant.message': {
      const data = event.data;
      if (
        !data.interactionId ||
        ('parentToolCallId' in data && data.parentToolCallId) ||
        data.toolRequests?.length ||
        (data.phase && data.phase !== 'final_answer')
      )
        break;
      const matches = Object.values(next.inputs).filter(
        (input) => !input.outcome && input.interactionId === data.interactionId
      );
      if (
        typeof data.content === 'string' &&
        matches.filter((input) => !input.steering).length <= 1
      )
        for (const input of matches) input.replyReport += data.content;
      break;
    }
    case 'session.idle':
      if (event.data.aborted) {
        next.status = 'stopped';
      } else if (
        Object.keys(next.inputs).length &&
        !['failed', 'needs_you', 'stopped'].includes(next.status)
      ) {
        for (const input of Object.values(next.inputs))
          if (input.state === 'observed' && input.replyReport && !input.outcome) {
            input.replyAvailability = 'complete';
            input.outcome = 'done';
            input.endedAt = Date.parse(event.timestamp);
          }
        next.status = Object.values(next.inputs).every((input) => input.outcome)
          ? 'done'
          : 'running';
      }
      break;
    case 'abort':
    case 'session.shutdown':
      if (!['done', 'failed'].includes(next.status)) next.status = 'stopped';
      break;
    case 'session.error':
      next.status = 'failed';
      break;
  }
  if (next.status === 'stopped' || next.status === 'failed')
    for (const input of Object.values(next.inputs))
      if (!input.outcome) {
        input.outcome = next.status;
        input.endedAt = Date.parse(event.timestamp);
      }
  return next;
}

function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Copilot worker timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function openCopilotWorker(config: CopilotWorkerConfig) {
  if (![config.cliPath, config.cwd, config.stateDirectory].every(isAbsolute))
    throw new Error('Copilot worker paths must be absolute');
  const timeoutMs = config.timeoutMs ?? 10_000;
  if (config.todoId) await prepareWorkerOutputs(config.cwd, config.todoId);
  const env = {
    ...buildSafeProcessEnv(config.env),
    ...workerWorkEnvironment(config.cwd, config.todoId),
  };
  const version =
    config.expectedVersion ?? (await copilotCliVersion(config.cliPath, env, timeoutMs));
  const client = copilotRuntimeClient(
    version,
    config.cliPath,
    env,
    config.stateDirectory,
    config.cwd
  );
  const expectedVersion =
    config.expectedVersion ??
    (client instanceof ProtocolFourClient ? version : COPILOT_CLI_VERSION);
  let closing: Promise<void> | undefined;
  let unsubscribe = () => {};
  let closed = false;
  let state: WorkerState = { status: 'queued', inputs: {} };
  const seen = new Map<string, string | undefined>();
  const terminal = Promise.withResolvers<void>();
  const submitted = new Set<string>();
  const persisted = new Map<string, InputState>();
  const settled = new Set<string>();
  const pending: SessionEvent[] = [];
  let flush = () => {};
  let submitting = 0;
  const prune = () => {
    try {
      if (config.onInput)
        for (const id of submitted) {
          const input = state.inputs[id];
          const previous = persisted.get(id);
          if (
            previous &&
            previous.state === input.state &&
            previous.interactionId === input.interactionId &&
            previous.replyReport === input.replyReport &&
            previous.outcome === input.outcome &&
            previous.replyAvailability === input.replyAvailability
          )
            continue;
          config.onInput(id, input);
          persisted.set(id, { ...input });
        }
    } catch {
      state.status = 'unreachable';
      terminal.resolve();
      return;
    }
    for (const id of submitted) if (state.inputs[id].outcome) settled.add(id);
    while (settled.size > 64) {
      const id = settled.values().next().value!;
      delete state.inputs[id];
      submitted.delete(id);
      persisted.delete(id);
      settled.delete(id);
    }
    for (const [key, id] of seen) {
      if (seen.size <= 512) break;
      const input = id && Object.hasOwn(state.inputs, id) ? state.inputs[id] : undefined;
      if (!input || input.outcome) seen.delete(key);
    }
    if (seen.size > 512) {
      seen.clear();
      state.status = 'unreachable';
    }
  };
  const close = () =>
    (closing ??= (async () => {
      closed = true;
      unsubscribe();
      state.status = 'unreachable';
      try {
        const errors = await bounded(client.stop(), timeoutMs);
        if (errors.length) await client.forceStop();
      } catch {
        await client.forceStop();
      }
    })());
  let session: Session;
  let listen: (handler: (event: SessionEvent) => void) => () => void;
  try {
    await bounded(client.start(), timeoutMs);
    const status = await bounded(client.getStatus(), timeoutMs);
    if (status.version !== expectedVersion)
      throw new Error('Unsupported Copilot worker runtime version');
    if (!(await bounded(client.getAuthStatus(), timeoutMs)).isAuthenticated)
      throw new Error('Copilot login required: run copilot login in your terminal.');
    const model = (await bounded<(ModelInfo | Model)[]>(client.listModels(), timeoutMs)).find(
      (model) => model.id === config.model
    );
    if (!model) throw new CopilotModelUnavailableError('Unsupported Copilot model ID.');
    const effort = model.capabilities?.supports?.reasoningEffort
      ? model.supportedReasoningEfforts?.find((effort) => effort === config.effort)
      : undefined;
    if (config.effort !== undefined && effort === undefined)
      throw new CopilotEffortUnavailableError(
        `Copilot model ${config.model} does not support reasoning effort ${JSON.stringify(config.effort)}.`
      );
    const policy = {
      systemMessage: {
        content: workerWorkLocationsBrief(
          config.cwd,
          config.todoId,
          await skippedDirectories(config.cwd)
        ),
      },
      workingDirectory: config.cwd,
      model: config.model,
    };
    const availableTools = ['bash', 'ask_user'];
    const onPermissionRequest = (request: unknown) =>
      sendsReply(request) ? { kind: 'approve-once' as const } : { kind: 'no-result' as const };
    if (client instanceof ProtocolFourClient) {
      const options = {
        ...policy,
        inference: { reasoningEffort: effort },
        tools: { availableTools },
        permissions: { onRequest: onPermissionRequest },
      };
      const opened = await bounded(
        config.resume
          ? client.resumeSession(config.sessionId, { ...options, continuePendingWork: false })
          : client.createSession({ ...options, sessionId: config.sessionId }),
        timeoutMs
      );
      session = opened;
      listen = (handler) => opened.on(handler);
    } else {
      const options = { ...policy, reasoningEffort: effort, availableTools, onPermissionRequest };
      const opened = await bounded(
        config.resume
          ? client.resumeSession(config.sessionId, { ...options, continuePendingWork: false })
          : client.createSession({ ...options, sessionId: config.sessionId }),
        timeoutMs
      );
      session = opened;
      listen = (handler) => opened.on(handler);
    }
    if (effort !== undefined) {
      const observed = await bounded(session.rpc.model.getCurrent(), timeoutMs);
      const confirmed = workStartConfiguration.confirm(
        { model: config.model, effort },
        { model: observed.modelId, effort: observed.reasoningEffort }
      );
      if (!confirmed.ok) throw new Error(`${confirmed.detail} No prompt was sent.`);
    }
    if (config.permissionMode) {
      await bounded(session.rpc.permissions.setMode({ mode: config.permissionMode }), timeoutMs);
      const { mode } = await bounded(session.rpc.permissions.getMode(), timeoutMs);
      if (mode !== config.permissionMode)
        throw new CopilotPermissionModeError(
          `Copilot applied permission mode ${mode}, not ${config.permissionMode}. No prompt was sent.`
        );
    }
    const receive = (event: SessionEvent) => {
      if (closed || state.status === 'unreachable' || !event.id || seen.has(event.id)) return;
      if (event.type === 'user.message' && !Object.hasOwn(state.inputs, event.data.messageId ?? ''))
        return;
      const messageKey =
        event.type === 'assistant.message'
          ? `message:${event.data.messageId}`
          : event.type === 'user.message' && event.data.messageId
            ? `user:${event.data.messageId}`
            : event.id;
      if (seen.has(messageKey)) return;
      const inputId =
        event.type === 'user.message'
          ? event.data.messageId
          : event.type === 'assistant.message'
            ? Object.keys(state.inputs).find(
                (id) => state.inputs[id].interactionId === event.data.interactionId
              )
            : undefined;
      seen.set(event.id, inputId);
      seen.set(messageKey, inputId);
      const before = state.status;
      state = projectCopilotEvent(state, event);
      prune();
      if (state.status !== before) config.onStatus?.(state.status);
      if (['done', 'failed', 'stopped'].includes(state.status)) terminal.resolve();
    };
    flush = () => {
      for (const event of pending.splice(0)) receive(event);
    };
    unsubscribe = listen((event) => {
      if (
        ![
          'user.message',
          'assistant.message',
          'session.idle',
          'session.error',
          'session.resume',
          'session.shutdown',
          'abort',
          'tool.execution_complete',
          'permission.requested',
          'permission.completed',
          'user_input.requested',
          'user_input.completed',
          'elicitation.requested',
          'elicitation.completed',
        ].includes(event.type)
      )
        return;
      if (!submitting) receive(event);
      else if (pending.length < 512) pending.push(event);
      else state.status = 'unreachable';
    });
    for (const eventType of ['user_input.requested', 'elicitation.requested'])
      await bounded(session.rpc.eventLog.registerInterest({ eventType }), timeoutMs);
  } catch (error) {
    await close().catch((cleanup) => {
      if (error instanceof Error)
        error.cause =
          error.cause === undefined ? cleanup : new AggregateError([error.cause, cleanup]);
    });
    throw error;
  }
  const requireOpen = () => {
    if (closed || state.status === 'unreachable') throw new Error('Copilot worker is disconnected');
  };
  return {
    terminal: terminal.promise,
    async submit(
      prompt: string,
      mode: 'enqueue' | 'immediate' = 'enqueue'
    ): Promise<WorkInputReceipt> {
      requireOpen();
      if (submitting + Object.values(state.inputs).filter((input) => !input.outcome).length >= 64)
        throw new Error('Copilot worker has 64 unsettled inputs');
      if (['done', 'failed', 'stopped'].includes(state.status)) state.status = 'queued';
      submitting++;
      try {
        const inputId = await bounded(session.send({ prompt, mode }), timeoutMs);
        requireOpen();
        if (!inputId) throw new Error('Copilot did not return an input id');
        submitted.add(inputId);
        if (!Object.hasOwn(state.inputs, inputId))
          state.inputs = {
            ...state.inputs,
            [inputId]: {
              state: 'pending',
              human: false,
              replyReport: '',
              replyAvailability: 'incomplete',
            },
          };
        if (submitting === 1) flush();
        requireOpen();
        if (
          state.inputs[inputId].state === 'pending' &&
          !['running', 'needs_you', 'failed', 'stopped'].includes(state.status)
        )
          state.status = 'queued';
        prune();
        requireOpen();
        return { executionId: config.sessionId, inputId };
      } catch (error) {
        state.status = 'unreachable';
        throw error;
      } finally {
        submitting--;
      }
    },
    peekStatus(): WorkerState['status'] {
      return state.status;
    },
    async snapshot(): Promise<WorkerState> {
      if (!closed && ['queued', 'running', 'needs_you'].includes(state.status)) {
        try {
          await bounded(client.ping(), timeoutMs);
        } catch {
          state.status = 'unreachable';
        }
      }
      return structuredClone({
        ...state,
        inputs: Object.fromEntries(
          Object.entries(state.inputs).filter(([id]) => submitted.has(id))
        ),
      });
    },
    async rename(name: string) {
      requireOpen();
      await bounded(session.rpc.name.set({ name }), timeoutMs);
    },
    async compact() {
      requireOpen();
      const result = await bounded(session.rpc.history.compact(), WORKER_COMPACTION_TIMEOUT_MS);
      return result.success === true;
    },
    async withdraw(inputId: string) {
      requireOpen();
      const { items } = await bounded(session.rpc.queue.pendingItems(), timeoutMs);
      const item = items.find((entry) => entry.messageId === inputId);
      if (!item) return false;
      let removed: boolean;
      try {
        ({ removed } = await bounded(session.rpc.queue.removeAt({ id: item.id }), timeoutMs));
      } catch (error) {
        state.status = 'unreachable';
        throw error;
      }
      const input = Object.hasOwn(state.inputs, inputId) ? state.inputs[inputId] : undefined;
      if (removed && input && !input.outcome) {
        input.outcome = 'stopped';
        if (
          ['queued', 'running'].includes(state.status) &&
          Object.values(state.inputs).every((entry) => entry.outcome)
        )
          state.status = 'done';
        prune();
        if (state.status === 'done') terminal.resolve();
      }
      return removed;
    },
    async abort() {
      requireOpen();
      try {
        await bounded(session.abort(), timeoutMs);
      } catch (error) {
        state.status = 'unreachable';
        throw error;
      }
    },
    close,
  };
}
