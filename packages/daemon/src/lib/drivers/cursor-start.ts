import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoWorkerPermissionMode } from '@hyperneo/shared/types/settings';
import {
  type CursorChanges,
  configureCursor,
  CURSOR_CLIENT_CAPABILITIES,
  CursorConfig,
  cursorIdentity,
  restoreCursor,
} from './cursor-configuration.ts';
import {
  ACP_PERMISSION_HELD,
  acpPermissionAsk,
  acpPermissionDecision,
  AcpPermissionHolds,
  withPermissionQuestion,
} from './acp-permission-question.ts';
import { withOwnReplySender } from '../messaging/session-reply.ts';
import { JsonRpcRequestTimeoutError, ProcessJsonRpcTransport } from '../process-json-rpc.ts';
import { buildSafeProcessEnv } from '../safe-process-env.ts';
import { replyCommandPermission } from './reply-command-permission.ts';
import { selectLocalStartFolder } from './start-folder.ts';
import type {
  Rejected,
  Result,
  StartRequest,
  WorkDelivery,
  WorkDetail,
  WorkRef,
  WorkSessionFact,
  WorkStarted,
} from './types.ts';
import { reject } from './work-operations.ts';

const START_TIMEOUT_MS = 30_000;
const RESTORE_TIMEOUT_MS = 5_000;
const STOP_TIMEOUT_MS = 10_000;
const TURN_TIMEOUT_MINUTES = 60;
const RETAINED_TURNS = 100;
const MAX_REPLY_CHARS = 16_000;
const AUTH_REQUIRED = -32000;
const SIGN_IN_DETAIL = 'Sign in to Cursor CLI with cursor-agent login before starting a session.';
const Init = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({ loadSession: z.boolean().optional() }),
});
const Session = z.object({ sessionId: z.string().min(1) });
const Update = Session.extend({
  update: z.object({
    sessionUpdate: z.literal('agent_message_chunk'),
    content: z.object({ type: z.literal('text'), text: z.string() }),
  }),
});
const Permission = z.object({
  toolCall: z.object({ toolCallId: z.string(), kind: z.string().nullish() }),
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});
const ToolCall = z.object({
  update: z.object({
    sessionUpdate: z.literal('tool_call'),
    toolCallId: z.string(),
    rawInput: z.object({ command: z.string() }),
  }),
});
const Completion = z.object({ stopReason: z.string() });
type Gate<Value> = { value: Value } | { reason: Rejected };
type Receipt = NonNullable<WorkDelivery['receipt']>;
type StopResult = Result<{ stopped: boolean }>;
type ActivePrompt = {
  stop: () => Promise<StopResult>;
  steer: (message: string) => Result<WorkDelivery>;
};

export function cursorPermissionOutcome(
  params: unknown,
  commands: ReadonlyMap<string, string>,
  permissionMode?: NeoWorkerPermissionMode
) {
  const request = Permission.safeParse(params).data;
  const kind = request?.toolCall.kind;
  return replyCommandPermission(
    request?.options ?? [],
    request && kind === 'execute' ? commands.get(request.toolCall.toolCallId) : undefined,
    process.platform,
    permissionMode === 'bypassPermissions' || (permissionMode === 'acceptEdits' && kind === 'edit')
  );
}

async function within<T>(pending: Promise<T>, ms: number, detail: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, refuse) => {
    timer = setTimeout(() => refuse(new Error(detail)), ms);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function openSession(
  transport: ProcessJsonRpcTransport,
  cwd: string,
  resumeId?: string
): Promise<Result<{ id: string; options: z.infer<typeof CursorConfig>['configOptions'] }>> {
  const initialized = await transport.sendRequest('initialize', {
    protocolVersion: 1,
    clientCapabilities: CURSOR_CLIENT_CAPABILITIES,
  });
  if ('error' in initialized && initialized.error.code === AUTH_REQUIRED)
    return reject('unreachable', SIGN_IN_DETAIL, true);
  const init = Init.safeParse('result' in initialized ? initialized.result : undefined);
  if (!init.success) return reject('unreachable', 'Cursor CLI must support ACP version 1.', true);
  if (resumeId && !init.data.agentCapabilities.loadSession)
    return reject('not_supported', 'This Cursor CLI does not support ACP session loading.', true);
  const opened = await transport.sendRequest(resumeId ? 'session/load' : 'session/new', {
    cwd,
    mcpServers: [],
    ...(resumeId ? { sessionId: resumeId } : {}),
  });
  if ('error' in opened) {
    return reject(
      'unreachable',
      opened.error.code === AUTH_REQUIRED
        ? SIGN_IN_DETAIL
        : `Cursor CLI rejected session ${resumeId ? 'load' : 'creation'} (${opened.error.code}).`,
      true
    );
  }
  const id = resumeId ?? Session.safeParse(opened.result).data?.sessionId;
  const options = CursorConfig.safeParse(opened.result).data?.configOptions;
  return id
    ? { ok: true, value: { id, options } }
    : reject('not_delivered', 'Cursor CLI did not confirm the session.', true);
}

export function createCursorStart(
  executable: string,
  machine: string,
  adapter: string,
  readOwnedFolder: (id: string) => Promise<string | undefined> = async () => undefined,
  writeSession: (session: WorkSessionFact) => void = () => {},
  isArchived: (id: string) => boolean = () => false
) {
  const running = new Set<ProcessJsonRpcTransport>();
  const activePrompts = new Map<string, ActivePrompt>();
  const sessions = new Map<string, WorkDetail>();
  const completed = new Set<string>();
  const reserved = new Set<string>();
  const holds = new AcpPermissionHolds();
  let closing = false;

  const showHold = (id: string) => {
    const work = sessions.get(id);
    if (work)
      writeSession({
        id,
        name: work.title,
        status: holds.head(id) ? 'needs_you' : 'running',
        lastActivityAt: Date.now(),
      });
  };

  const admitStart = (request: StartRequest): Gate<StartRequest> =>
    closing
      ? { reason: reject('unreachable', 'The Cursor CLI driver is shutting down.', true) }
      : { value: request };

  const selectFolder = (request: StartRequest): Gate<string> => {
    const selected = selectLocalStartFolder(
      request,
      { machine, homeDir: homedir(), folderExists: existsSync, makeFolder: mkdirSync },
      'Cursor CLI needs a local workspace.'
    );
    if ('reason' in selected) return { reason: { ...selected.reason, notSent: true } };
    return selected;
  };

  const requireDirectory = (cwd: string): Gate<string> =>
    isAbsolute(cwd) && statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
      ? { value: cwd }
      : {
          reason: reject(
            'invalid_place',
            'Cursor CLI needs an absolute workspace directory.',
            true
          ),
        };

  const connect = async (
    cwd: string,
    resumeId?: string,
    permissionMode?: NeoWorkerPermissionMode
  ) => {
    let collecting: string | undefined;
    let owner: string | undefined;
    let reply = '';
    const commands = new Map<string, string>();
    const transport: ProcessJsonRpcTransport = new ProcessJsonRpcTransport({
      command: executable,
      args: ['acp'],
      cwd,
      env: buildSafeProcessEnv(),
      replaceEnv: true,
      requestTimeoutMs: TURN_TIMEOUT_MINUTES * 60_000,
      onStderr: () => {},
      onRequest: ({ id, method, params }) => {
        if (method === 'session/request_permission') {
          const outcome = cursorPermissionOutcome(params, commands, permissionMode);
          const ask =
            owner && outcome.outcome.outcome === 'cancelled'
              ? acpPermissionAsk(id, params, Date.now())
              : null;
          if (!owner || !ask) return transport.sendResponse(id, outcome);
          holds.hold(owner, ask, (result) => transport.sendResponse(id, result));
          showHold(owner);
        } else transport.sendErrorResponse(id, { code: -32601, message: 'Method not supported' });
      },
      onNotification: ({ method, params }) => {
        if (method !== 'session/update') return;
        const call = ToolCall.safeParse(params).data?.update;
        if (call && collecting) commands.set(call.toolCallId, call.rawInput.command);
        const update = Update.safeParse(params);
        if (update.success && update.data.sessionId === collecting)
          reply += update.data.update.content.text.slice(0, MAX_REPLY_CHARS - reply.length);
      },
    });
    running.add(transport);
    const close = async () => {
      await transport.close();
      running.delete(transport);
    };
    const opened = await within(
      openSession(transport, cwd, resumeId),
      START_TIMEOUT_MS,
      resumeId ? 'Cursor CLI session load timed out.' : 'Cursor CLI session creation timed out.'
    ).catch((error: unknown) =>
      reject(
        'unreachable',
        error instanceof Error ? error.message : 'Cursor CLI could not start.',
        true
      )
    );
    if (!opened.ok) {
      await close();
      return { reason: opened };
    }
    const { id, options } = opened.value;
    owner = id;
    return {
      value: {
        id,
        options,
        cwd,
        transport,
        close,
        collect: () => {
          collecting = id;
          reply = '';
        },
        readReply: () => reply,
      },
    };
  };

  type Opened = NonNullable<Awaited<ReturnType<typeof connect>>['value']>;
  const launchTurn = (
    opened: Opened,
    target: Pick<WorkDetail, 'title' | 'place' | 'permissionMode'>,
    message: string,
    receipt?: Receipt,
    steered = false
  ): WorkDetail => {
    const { id, options, cwd, transport, close, collect, readReply } = opened;
    const work: WorkDetail = {
      ref: { adapter, id },
      ...cursorIdentity(options),
      title: target.title,
      place: { ...target.place, folder: cwd },
      execution: { machine, directory: cwd },
      ...(target.permissionMode ? { permissionMode: target.permissionMode } : {}),
      status: 'running',
      lastActivityAt: Date.now(),
      watchHint: 'Open this session in Cursor CLI. HyperNeo shows the most recent owned turn.',
    };
    completed.delete(id);
    sessions.set(id, receipt ? { ...work, inputEvidence: { receipt, state: 'pending' } } : work);
    writeSession({ id, name: work.title, status: 'running', lastActivityAt: work.lastActivityAt });
    let promptEnded = false;
    const isCurrent = () => activePrompts.get(id) === activePrompt;
    const finish = async (status: WorkDetail['status'], detail: string) => {
      if (!isCurrent()) return;
      activePrompts.delete(id);
      holds.cancel(id);
      await close();
      const at = Date.now();
      const reply = status === 'failed' ? '' : readReply();
      sessions.set(id, {
        ...work,
        status,
        lastActivityAt: at,
        ...(reply ? { lastReply: reply, lastReplyAt: at } : {}),
        turnEnds: [
          {
            id: receipt?.inputId ?? id,
            at,
            startedAt: work.lastActivityAt,
            message: reply || detail,
          },
        ],
        ...(receipt
          ? {
              inputEvidence:
                status === 'done'
                  ? {
                      receipt,
                      state: 'observed' as const,
                      transcriptState: 'completed' as const,
                      exchange: [
                        { at: work.lastActivityAt, role: 'user' as const, text: message },
                        ...(reply ? [{ at, role: 'agent' as const, text: reply }] : []),
                      ],
                      exchangeCut: reply.length === MAX_REPLY_CHARS,
                      ...(reply ? { replyAt: at } : {}),
                    }
                  : { receipt, state: 'unavailable' as const },
            }
          : {}),
      });
      writeSession({ id, name: work.title, status, lastActivityAt: at });
      completed.add(id);
      if (completed.size > RETAINED_TURNS) {
        const oldest = completed.values().next().value!;
        completed.delete(oldest);
        sessions.delete(oldest);
      }
    };
    if (!steered) collect();
    const promptResult = transport
      .sendRequest(
        'session/prompt',
        { sessionId: id, prompt: [{ type: 'text', text: message }] },
        {
          onResponseFrame: () => {
            promptEnded = true;
            if (!isCurrent()) collect();
          },
        }
      )
      .then((response) => Completion.safeParse('result' in response ? response.result : undefined));
    void promptResult.then(
      (result) => {
        const reason = result.data?.stopReason;
        if (reason === 'end_turn') return finish('done', '');
        if (reason === 'cancelled') return finish('stopped', '');
        return finish(
          'failed',
          'Cursor CLI did not complete the turn. Check the session before retrying.'
        );
      },
      (error: unknown) =>
        finish(
          'failed',
          error instanceof JsonRpcRequestTimeoutError
            ? `The Cursor CLI turn exceeded the ${TURN_TIMEOUT_MINUTES}-minute limit. Check the session before retrying.`
            : 'Cursor CLI disconnected during the turn. Check the session before retrying.'
        )
    );
    let stopResult: Promise<StopResult> | undefined;
    const cancelPrompt = () => {
      if (stopResult) return stopResult;
      if (!promptEnded && isCurrent()) {
        transport.sendNotification('session/cancel', { sessionId: id });
        holds.cancel(id);
      }
      const detail = 'Cursor CLI did not confirm cancellation. Check work.status before retrying.';
      stopResult = within(promptResult, STOP_TIMEOUT_MS, detail).then(
        (result): StopResult => {
          const reason = result.data?.stopReason;
          return reason === 'cancelled' || reason === 'end_turn'
            ? { ok: true, value: { stopped: reason === 'cancelled' } }
            : reject('unreachable', detail);
        },
        () => reject('unreachable', detail)
      );
      return stopResult;
    };
    const activePrompt: ActivePrompt = {
      stop: cancelPrompt,
      steer: (nextMessage) => {
        if (closing) return reject('unreachable', 'The Cursor CLI driver is shutting down.', true);
        if (promptEnded || stopResult)
          return reject('not_open', 'There is no active Cursor CLI prompt to steer.', true);
        if (steered)
          return reject('busy', 'A Cursor CLI steering request is already active.', true);
        const nextReceipt = { executionId: id, inputId: crypto.randomUUID() };
        launchTurn(opened, target, nextMessage, nextReceipt, true);
        return { ok: true, value: { delivered: false, unconfirmed: true, receipt: nextReceipt } };
      },
    };
    activePrompts.set(id, activePrompt);
    return work;
  };

  const launch = async (opened: Opened, request: StartRequest): Promise<Result<WorkStarted>> => {
    if (closing || sessions.has(opened.id) || reserved.has(opened.id)) {
      await opened.close();
      return reject('not_delivered', 'Cursor CLI could not establish a new owned session.', true);
    }
    const changes: CursorChanges = { applied: [], stopped: false };
    const configured =
      request.model === undefined && request.effort === undefined
        ? { ok: true as const, value: opened.options }
        : await within(
            configureCursor(opened.transport, opened.id, opened.options, request, changes),
            START_TIMEOUT_MS,
            'Cursor CLI session configuration timed out.'
          ).catch(async () => {
            await within(
              restoreCursor(opened.transport, opened.id, changes),
              RESTORE_TIMEOUT_MS,
              'Cursor CLI session restore timed out.'
            ).catch(() => undefined);
            return reject(
              'unreachable',
              'Cursor CLI could not confirm session configuration.',
              true
            );
          });
    if (!configured.ok || closing) {
      await opened.close();
      return configured.ok
        ? reject('unreachable', 'The Cursor CLI driver is shutting down.', true)
        : configured;
    }
    const work = launchTurn(
      { ...opened, options: configured.value },
      {
        title: request.sessionTitle ?? request.title,
        place: request.place,
        permissionMode: request.permissionMode,
      },
      withOwnReplySender(request.message, `${adapter}:${opened.id}`)
    );
    return { ok: true, value: work };
  };

  const launchStart = (superpipe({})('cursor-start') as PipelineAPI)
    .input(['request'])
    .pipe(admitStart, 'request', 'result:started')
    .pipe(selectFolder, 'started', 'result:started')
    .pipe(requireDirectory, 'started', 'result:started')
    .pipe(
      (cwd: string, request: StartRequest) => connect(cwd, undefined, request.permissionMode),
      ['started', 'request'],
      'result:started'
    )
    .pipe(launch, ['started', 'request'], 'started')
    .endAsync('started') as (request: StartRequest) => Promise<Result<WorkStarted>>;

  const ownedFolder = async (ref: WorkRef): Promise<Gate<string>> => {
    const cwd = ref.adapter === adapter ? await readOwnedFolder(ref.id) : undefined;
    return cwd
      ? { value: cwd }
      : { reason: reject('not_started_by_us', 'Choose a session started by HyperNeo.', true) };
  };

  const withIdleSession = async <Value>(
    id: string,
    effect: () => Promise<Result<Value>>
  ): Promise<Result<Value>> => {
    if (reserved.has(id) || activePrompts.has(id) || sessions.get(id)?.status === 'running')
      return reject('busy', 'Cursor CLI is already working in this session.', true);
    if (closing) return reject('unreachable', 'The Cursor CLI driver is shutting down.', true);
    reserved.add(id);
    try {
      return await effect();
    } finally {
      reserved.delete(id);
    }
  };

  const resume = (ref: WorkRef, cwd: string, message: string): Promise<Result<WorkDelivery>> =>
    withIdleSession(ref.id, async () => {
      const { id } = ref;
      if (isArchived(id)) return reject('not_open', 'Restore this Cursor CLI session first.', true);
      const previous = sessions.get(id);
      const opened = await connect(
        cwd,
        id,
        previous?.permissionMode as NeoWorkerPermissionMode | undefined
      );
      if (!opened.value) return opened.reason;
      if (closing) {
        await opened.value.close();
        return reject('unreachable', 'The Cursor CLI driver is shutting down.', true);
      }
      const receipt = { executionId: id, inputId: crypto.randomUUID() };
      const target = previous ?? {
        title: 'Cursor CLI session',
        place: { machine, name: basename(cwd) || cwd },
      };
      launchTurn(opened.value, target, message, receipt);
      return { ok: true, value: { delivered: false, unconfirmed: true, receipt } };
    });

  const send = (superpipe({})('cursor-send') as PipelineAPI)
    .input(['ref', 'message'])
    .pipe(ownedFolder, 'ref', 'result:delivery')
    .pipe(requireDirectory, 'delivery', 'result:delivery')
    .pipe(resume, ['ref', 'delivery', 'message'], 'delivery')
    .endAsync('delivery') as (ref: WorkRef, message: string) => Promise<Result<WorkDelivery>>;

  const selectStop = (ref: WorkRef): Gate<(() => Promise<StopResult>) | null> =>
    ref.adapter === adapter && sessions.has(ref.id)
      ? { value: activePrompts.get(ref.id)?.stop ?? null }
      : {
          reason: reject(
            'not_found',
            'This daemon has no owned Cursor CLI turn for that session.',
            true
          ),
        };

  const stop = (superpipe({})('cursor-stop') as PipelineAPI)
    .input(['ref'])
    .pipe(selectStop, 'ref', 'result:stopped')
    .pipe(
      (cancel: (() => Promise<StopResult>) | null) =>
        cancel ? cancel() : { ok: true, value: { stopped: false } },
      'stopped',
      'stopped'
    )
    .endAsync('stopped') as (ref: WorkRef) => Promise<StopResult>;

  const status = async (
    ref: WorkRef,
    _since?: number,
    receipt?: Receipt
  ): Promise<Result<WorkDetail>> => {
    const work = ref.adapter === adapter ? sessions.get(ref.id) : undefined;
    if (!work)
      return reject(
        'not_found',
        'This daemon has no retained Cursor CLI turn for that session.',
        true
      );
    const evidence = work.inputEvidence;
    if (
      receipt &&
      (evidence?.receipt.inputId !== receipt.inputId ||
        evidence.receipt.executionId !== receipt.executionId)
    )
      return {
        ok: true,
        value: withPermissionQuestion(
          { ...work, inputEvidence: { receipt, state: 'unavailable' } },
          holds.head(ref.id)
        ),
      };
    return { ok: true, value: withPermissionQuestion(work, holds.head(ref.id)) };
  };

  const answerHeld = (ref: WorkRef, message: string): Result<WorkDelivery> | null => {
    if (ref.adapter !== adapter || !holds.head(ref.id)) return null;
    const decision = acpPermissionDecision(message);
    if (!decision) return reject('busy', ACP_PERMISSION_HELD, true);
    holds.answer(ref.id, decision === 'approve');
    showHold(ref.id);
    return { ok: true, value: { delivered: true } };
  };

  return {
    withIdleSession,
    start: (request: StartRequest) => launchStart(request),
    permissionModes: ['bypassPermissions', 'acceptEdits'] as const,
    send: async (ref: WorkRef, message: string) => answerHeld(ref, message) ?? send(ref, message),
    async steer(ref: WorkRef, message: string): Promise<Result<WorkDelivery>> {
      if (ref.adapter === adapter && holds.head(ref.id))
        return reject('busy', ACP_PERMISSION_HELD, true);
      const prompt = ref.adapter === adapter ? activePrompts.get(ref.id) : undefined;
      return (
        prompt?.steer(message) ??
        reject('not_open', 'There is no active Cursor CLI prompt to steer.', true)
      );
    },
    status,
    stop,
    async close() {
      closing = true;
      await Promise.all([...running].map((transport) => transport.close()));
    },
  };
}
