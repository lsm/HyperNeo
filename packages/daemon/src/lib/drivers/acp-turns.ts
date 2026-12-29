import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoWorkerPermissionMode } from '@hyperneo/shared/types/settings';
import { withOwnReplySender } from '../messaging/session-reply.ts';
import { JsonRpcRequestTimeoutError, ProcessJsonRpcTransport } from '../process-json-rpc.ts';
import { buildSafeProcessEnv } from '../safe-process-env.ts';
import {
  ACP_PERMISSION_HELD,
  acpPermissionAsk,
  acpPermissionDecision,
  AcpPermissionHolds,
  withPermissionQuestion,
} from './acp-permission-question.ts';
import { selectLocalStartFolder, workerOpeningMessage } from './start-folder.ts';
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
import { fileExists } from './file-presence.ts';

const STOP_TIMEOUT_MS = 10_000;
const TURN_TIMEOUT_MINUTES = 60;
const RETAINED_TURNS = 100;
const MAX_REPLY_CHARS = 16_000;
const AUTH_REQUIRED = -32000;
const Session = z.object({ sessionId: z.string().min(1) });
const Update = Session.extend({
  update: z.object({
    sessionUpdate: z.literal('agent_message_chunk'),
    content: z.object({ type: z.literal('text'), text: z.string() }),
  }),
});
const ToolCall = z.object({
  update: z.object({
    sessionUpdate: z.literal('tool_call'),
    toolCallId: z.string(),
    rawInput: z.object({ command: z.string() }),
  }),
});
const Completion = z.object({ stopReason: z.string() });

export type Gate<Value> = { value: Value } | { reason: Rejected };
type Receipt = NonNullable<WorkDelivery['receipt']>;
type StopResult = Result<{ stopped: boolean }>;
type ActivePrompt = {
  stop: () => Promise<StopResult>;
  steer: (message: string) => Result<WorkDelivery>;
};
export type AcpSession<Options> = {
  id: string;
  options: Options;
  cwd: string;
  transport: ProcessJsonRpcTransport;
  close: () => Promise<void>;
  stream: { collecting?: string; reply: string };
};
type EndedTurn = {
  id: string;
  status: WorkDetail['status'];
  failure?: string;
  message: string;
  superseded?: string;
  streamed: string;
};

export interface AcpDriver<Options> {
  name: string;
  cli: string;
  executable: string;
  args: string[];
  machine: string;
  adapter: string;
  clientCapabilities: object;
  startTimeoutMs: number;
  resume: { method: string; word: string; unsupported: string };
  signIn: string;
  unsupportedProtocol: string;
  steeringBusy: string;
  checkSession: string;
  stopsReadingAtResponse: boolean;
  releasesPromptBeforeClose: boolean;
  readOwnedFolder: (id: string) => Promise<string | undefined>;
  writeSession: (session: WorkSessionFact) => void;
  readCapabilities: (result: unknown) => { canResume: boolean } | undefined;
  readOptions: (result: unknown) => { options: Options } | undefined;
  identity: (options: Options) => Pick<WorkDetail, 'model' | 'effort'>;
  permission: (
    params: unknown,
    commands: ReadonlyMap<string, string>,
    mode?: NeoWorkerPermissionMode
  ) => { outcome: { outcome: string } };
  admitResume?: (id: string) => Rejected | undefined;
  configure: (
    session: AcpSession<Options>,
    request: Pick<StartRequest, 'model' | 'effort' | 'permissionMode'>
  ) => Promise<AcpSession<Options> | Rejected>;
  confirmSaved?: (session: AcpSession<Options>) => Promise<string | undefined>;
  readOutcome: (
    turn: EndedTurn
  ) => Promise<{ reply: string; endMessage: string; observed: boolean; cut?: boolean }>;
}

export async function within<T>(pending: Promise<T>, ms: number, detail: string): Promise<T> {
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

async function openSession<Options>(
  driver: AcpDriver<Options>,
  transport: ProcessJsonRpcTransport,
  cwd: string,
  resumeId?: string
): Promise<Result<{ id: string; options: Options }>> {
  const { name, resume } = driver;
  const initialized = await transport.sendRequest('initialize', {
    protocolVersion: 1,
    clientCapabilities: driver.clientCapabilities,
  });
  if ('error' in initialized && initialized.error.code === AUTH_REQUIRED)
    return reject('unreachable', driver.signIn, true);
  const capabilities = driver.readCapabilities(
    'result' in initialized ? initialized.result : undefined
  );
  if (!capabilities) return reject('unreachable', driver.unsupportedProtocol, true);
  if (resumeId && !capabilities.canResume) return reject('not_supported', resume.unsupported, true);
  const opened = await transport.sendRequest(resumeId ? resume.method : 'session/new', {
    cwd,
    mcpServers: [],
    ...(resumeId ? { sessionId: resumeId } : {}),
  });
  if ('error' in opened) {
    return reject(
      'unreachable',
      opened.error.code === AUTH_REQUIRED
        ? driver.signIn
        : `${name} rejected session ${resumeId ? resume.word : 'creation'} (${opened.error.code}).`,
      true
    );
  }
  const id = resumeId ?? Session.safeParse(opened.result).data?.sessionId;
  const read = driver.readOptions(opened.result);
  return id && read
    ? { ok: true, value: { id, options: read.options } }
    : reject('not_delivered', `${name} did not confirm the session.`, true);
}

export function createAcpTurns<Options>(driver: AcpDriver<Options>) {
  const { name, machine, adapter, writeSession } = driver;
  type Opened = AcpSession<Options>;
  const running = new Set<ProcessJsonRpcTransport>();
  const activePrompts = new Map<string, ActivePrompt>();
  const sessions = new Map<string, WorkDetail>();
  const completed = new Set<string>();
  const reserved = new Set<string>();
  const holds = new AcpPermissionHolds();
  let closing = false;
  const shuttingDown = () => reject('unreachable', `The ${name} driver is shutting down.`, true);
  const notSteerable = () =>
    reject('not_open', `There is no active ${name} prompt to steer.`, true);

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
    closing ? { reason: shuttingDown() } : { value: request };

  const selectFolder = async (request: StartRequest): Promise<Gate<string>> => {
    const selected = await selectLocalStartFolder(
      request,
      {
        machine,
        homeDir: homedir(),
        folderExists: fileExists,
        makeFolder: mkdir,
      },
      `${name} needs a local workspace.`
    );
    if ('reason' in selected) return { reason: { ...selected.reason, notSent: true } };
    return selected;
  };

  const requireDirectory = async (cwd: string): Promise<Gate<string>> =>
    isAbsolute(cwd) &&
    (
      await stat(cwd).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      })
    )?.isDirectory()
      ? { value: cwd }
      : { reason: reject('invalid_place', `${name} needs an absolute workspace directory.`, true) };

  const connect = async (
    cwd: string,
    resumeId?: string,
    permissionMode?: NeoWorkerPermissionMode
  ): Promise<Gate<Opened>> => {
    let owner: string | undefined;
    const stream: Opened['stream'] = { reply: '' };
    const commands = new Map<string, string>();
    const transport: ProcessJsonRpcTransport = new ProcessJsonRpcTransport({
      command: driver.executable,
      args: driver.args,
      cwd,
      env: buildSafeProcessEnv(),
      replaceEnv: true,
      requestTimeoutMs: TURN_TIMEOUT_MINUTES * 60_000,
      onStderr: () => {},
      onRequest: ({ id, method, params }) => {
        if (method === 'session/request_permission') {
          const outcome = driver.permission(params, commands, permissionMode);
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
        if (call && stream.collecting) commands.set(call.toolCallId, call.rawInput.command);
        const update = Update.safeParse(params);
        if (update.success && update.data.sessionId === stream.collecting)
          stream.reply += update.data.update.content.text.slice(
            0,
            MAX_REPLY_CHARS - stream.reply.length
          );
      },
    });
    running.add(transport);
    const close = async () => {
      await transport.close();
      running.delete(transport);
    };
    const opened = await within(
      openSession(driver, transport, cwd, resumeId),
      driver.startTimeoutMs,
      `${name} session ${resumeId ? driver.resume.word : 'creation'} timed out.`
    ).catch((error: unknown) =>
      reject(
        'unreachable',
        error instanceof Error ? error.message : `${name} could not start.`,
        true
      )
    );
    if (!opened.ok) {
      await close();
      return { reason: opened };
    }
    owner = opened.value.id;
    return { value: { ...opened.value, cwd, transport, close, stream } };
  };

  const launchTurn = (
    opened: Opened,
    target: Pick<WorkDetail, 'title' | 'place' | 'permissionMode'>,
    message: string,
    receipt?: Receipt,
    superseded?: string
  ): WorkDetail => {
    const { id, cwd, transport, close, stream } = opened;
    const work: WorkDetail = {
      ref: { adapter, id },
      ...driver.identity(opened.options),
      title: target.title,
      place: { ...target.place, folder: cwd },
      execution: { machine, directory: cwd },
      ...(target.permissionMode ? { permissionMode: target.permissionMode } : {}),
      status: 'running',
      lastActivityAt: Date.now(),
      watchHint: `Open this session in ${driver.cli}. HyperNeo shows the most recent owned turn.`,
    };
    completed.delete(id);
    sessions.set(id, receipt ? { ...work, inputEvidence: { receipt, state: 'pending' } } : work);
    writeSession({ id, name: work.title, status: 'running', lastActivityAt: work.lastActivityAt });
    let promptEnded = false;
    const isCurrent = () => activePrompts.get(id) === activePrompt;
    const collect = () => {
      stream.collecting = id;
      stream.reply = '';
    };
    const endPrompt = () => {
      promptEnded = true;
      if (!isCurrent()) collect();
      else if (driver.stopsReadingAtResponse) stream.collecting = undefined;
    };
    const finish = async (status: WorkDetail['status'], failure?: string) => {
      if (!isCurrent()) return;
      endPrompt();
      if (driver.releasesPromptBeforeClose) activePrompts.delete(id);
      holds.cancel(id);
      await close();
      const { reply, endMessage, observed, cut } = await driver.readOutcome({
        id,
        status,
        failure,
        message,
        superseded,
        streamed: stream.reply,
      });
      const at = Date.now();
      let inputEvidence: WorkDetail['inputEvidence'];
      if (receipt)
        inputEvidence =
          status === 'done' && observed
            ? {
                receipt,
                state: 'observed',
                transcriptState: 'completed',
                exchange: [
                  { at: work.lastActivityAt, role: 'user', text: message },
                  ...(reply ? [{ at, role: 'agent' as const, text: reply }] : []),
                ],
                exchangeCut: cut ?? reply.length === MAX_REPLY_CHARS,
                ...(reply ? { replyAt: at } : {}),
              }
            : { receipt, state: 'unavailable' };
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
            message: endMessage,
          },
        ],
        ...(inputEvidence ? { inputEvidence } : {}),
      });
      activePrompts.delete(id);
      writeSession({ id, name: work.title, status, lastActivityAt: at });
      completed.add(id);
      if (completed.size > RETAINED_TURNS) {
        const oldest = completed.values().next().value!;
        completed.delete(oldest);
        sessions.delete(oldest);
      }
    };
    if (superseded === undefined) collect();
    const promptResult = transport
      .sendRequest(
        'session/prompt',
        { sessionId: id, prompt: [{ type: 'text', text: message }] },
        { onResponseFrame: endPrompt }
      )
      .then((response) => Completion.safeParse('result' in response ? response.result : undefined));
    void promptResult.then(
      async (result) => {
        if (!isCurrent()) return;
        const unsaved = driver.confirmSaved && (await driver.confirmSaved(opened));
        if (unsaved) return finish('failed', unsaved);
        const reason = result.data?.stopReason;
        if (reason === 'end_turn') return finish('done');
        if (reason === 'cancelled') return finish('stopped');
        return finish('failed', `${name} did not complete the turn. ${driver.checkSession}`);
      },
      (error: unknown) =>
        finish(
          'failed',
          error instanceof JsonRpcRequestTimeoutError
            ? `The ${name} turn exceeded the ${TURN_TIMEOUT_MINUTES}-minute limit. ${driver.checkSession}`
            : `${name} disconnected during the turn. ${driver.checkSession}`
        )
    );
    let stopResult: Promise<StopResult> | undefined;
    const cancelPrompt = () => {
      if (stopResult) return stopResult;
      if (!promptEnded && isCurrent()) {
        transport.sendNotification('session/cancel', { sessionId: id });
        holds.cancel(id);
      }
      const detail = `${name} did not confirm cancellation. Check work.status before retrying.`;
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
        if (closing) return shuttingDown();
        if (promptEnded || stopResult) return notSteerable();
        if (superseded !== undefined) return reject('busy', driver.steeringBusy, true);
        const nextReceipt = { executionId: id, inputId: crypto.randomUUID() };
        launchTurn(opened, target, nextMessage, nextReceipt, message);
        return { ok: true, value: { delivered: false, unconfirmed: true, receipt: nextReceipt } };
      },
    };
    activePrompts.set(id, activePrompt);
    return work;
  };

  const configureOpen = async (
    opened: Opened,
    request: Parameters<typeof driver.configure>[1]
  ): Promise<Gate<Opened>> => {
    const configured = await driver.configure(opened, request);
    if ('ok' in configured) return { reason: configured };
    if (!closing) return { value: configured };
    await opened.close();
    return { reason: shuttingDown() };
  };

  const launch = async (
    opened: Opened,
    request: StartRequest,
    opening: string
  ): Promise<Result<WorkStarted>> => {
    const { id } = opened;
    if (closing || sessions.has(id) || reserved.has(id)) {
      await opened.close();
      return reject('not_delivered', `${name} could not establish a new owned session.`, true);
    }
    reserved.add(id);
    try {
      const configured = await configureOpen(opened, request);
      if ('reason' in configured) return configured.reason;
      const work = launchTurn(
        configured.value,
        {
          title: request.sessionTitle ?? request.title,
          place: request.place,
          permissionMode: request.permissionMode,
        },
        withOwnReplySender(opening, `${adapter}:${id}`)
      );
      return { ok: true, value: work };
    } finally {
      reserved.delete(id);
    }
  };

  const start = (superpipe({})('acp-start') as PipelineAPI)
    .input(['request'])
    .pipe(admitStart, 'request', 'result:started')
    .pipe(selectFolder, 'started', 'result:started')
    .pipe(requireDirectory, 'started', 'result:started')
    .pipe(workerOpeningMessage, ['request', 'started'], 'opening')
    .pipe(
      (cwd: string, request: StartRequest) => connect(cwd, undefined, request.permissionMode),
      ['started', 'request'],
      'result:started'
    )
    .pipe(launch, ['started', 'request', 'opening'], 'started')
    .endAsync('started') as (request: StartRequest) => Promise<Result<WorkStarted>>;

  const ownedFolder = async (ref: WorkRef): Promise<Gate<string>> => {
    const cwd = ref.adapter === adapter ? await driver.readOwnedFolder(ref.id) : undefined;
    return cwd
      ? { value: cwd }
      : { reason: reject('not_started_by_us', 'Choose a session started by HyperNeo.', true) };
  };

  const withIdleSession = async <Value>(
    id: string,
    effect: () => Promise<Result<Value>>
  ): Promise<Result<Value>> => {
    if (reserved.has(id) || activePrompts.has(id) || sessions.get(id)?.status === 'running')
      return reject('busy', `${name} is already working in this session.`, true);
    if (closing) return shuttingDown();
    reserved.add(id);
    try {
      return await effect();
    } finally {
      reserved.delete(id);
    }
  };

  const resume = ({ id }: WorkRef, cwd: string, message: string): Promise<Result<WorkDelivery>> =>
    withIdleSession(id, async () => {
      const refused = driver.admitResume?.(id);
      if (refused) return refused;
      const previous = sessions.get(id);
      const permissionMode = previous?.permissionMode as NeoWorkerPermissionMode | undefined;
      const connected = await connect(cwd, id, permissionMode);
      if ('reason' in connected) return connected.reason;
      const opened = await configureOpen(connected.value, { permissionMode });
      if ('reason' in opened) return opened.reason;
      const receipt = { executionId: id, inputId: crypto.randomUUID() };
      const target = previous ?? {
        title: `${driver.cli} session`,
        place: { machine, name: basename(cwd) || cwd },
      };
      launchTurn(opened.value, target, message, receipt);
      return { ok: true, value: { delivered: false, unconfirmed: true, receipt } };
    });

  const send = (superpipe({})('acp-send') as PipelineAPI)
    .input(['ref', 'message'])
    .pipe(ownedFolder, 'ref', 'result:delivery')
    .pipe(requireDirectory, 'delivery', 'result:delivery')
    .pipe(resume, ['ref', 'delivery', 'message'], 'delivery')
    .endAsync('delivery') as (ref: WorkRef, message: string) => Promise<Result<WorkDelivery>>;

  const selectPrompt = (ref: WorkRef): Gate<ActivePrompt | null> =>
    ref.adapter === adapter && sessions.has(ref.id)
      ? { value: activePrompts.get(ref.id) ?? null }
      : {
          reason: reject(
            'not_found',
            `This daemon has no owned ${name} turn for that session.`,
            true
          ),
        };

  const stop = (superpipe({})('acp-stop') as PipelineAPI)
    .input(['ref'])
    .pipe(selectPrompt, 'ref', 'result:stopped')
    .pipe(
      (prompt: ActivePrompt | null): Promise<StopResult> | StopResult =>
        prompt ? prompt.stop() : { ok: true, value: { stopped: false } },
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
        `This daemon has no retained ${name} turn for that session.`,
        true
      );
    const held = work.inputEvidence?.receipt;
    const foreign =
      receipt && (held?.inputId !== receipt.inputId || held.executionId !== receipt.executionId);
    return {
      ok: true,
      value: withPermissionQuestion(
        foreign ? { ...work, inputEvidence: { receipt, state: 'unavailable' } } : work,
        holds.head(ref.id)
      ),
    };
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
    ownedFolder,
    requireDirectory,
    isClosing: () => closing,
    control: {
      start: (request: StartRequest) => start(request),
      send: async (ref: WorkRef, message: string) => answerHeld(ref, message) ?? send(ref, message),
      async steer(ref: WorkRef, message: string): Promise<Result<WorkDelivery>> {
        if (ref.adapter === adapter && holds.head(ref.id))
          return reject('busy', ACP_PERMISSION_HELD, true);
        const prompt = ref.adapter === adapter ? activePrompts.get(ref.id) : undefined;
        return prompt?.steer(message) ?? notSteerable();
      },
      status,
      stop,
    },
    async close() {
      closing = true;
      await Promise.all([...running].map((transport) => transport.close()));
    },
  };
}
