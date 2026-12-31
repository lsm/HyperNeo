import type { JsonRpcNotification, JsonRpcRequest } from '@hyperneo/shared';
import { Logger } from '../logger.ts';
import { CodexRequestError, resumeCodexThread, type CodexAppServer } from './codex-app-server.ts';
import { readOpenCodexTurn } from './codex-desktop-adapter.ts';

const log = new Logger('codex-live-requests');
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const LATEST_TURNS = { limit: 50, itemsView: 'notLoaded' };
const RELEASE_WRITER_SOON = { thread_unload_delay_secs: 1 };
const TERMINAL_TURNS = new Set(['completed', 'interrupted', 'failed']);

export interface CodexLiveFact {
  active: boolean;
  waiting: boolean;
  turnId?: string;
  settled: boolean;
}

export interface CodexPrompt {
  turnId: string;
  text: string;
}

interface WaitBoundary {
  turnId: string;
  wait: number;
  at?: number;
}

interface TurnWait {
  boundary: WaitBoundary;
  seen: Set<JsonRpcRequest['id']>;
  lastSettledWaiting?: boolean;
}

export interface CodexThreadFacts {
  live?: CodexLiveFact;
  terminal: ReadonlySet<string>;
  prompts: readonly CodexPrompt[];
  reconciling: boolean;
  waitBoundary?: WaitBoundary;
}

export interface CodexOpenThread {
  threadId: string;
  turnId?: string;
}

export interface CodexLiveRequests {
  facts(threadId: string): CodexThreadFacts;
  reconcile(threadId: string, rolloutTurn?: string): void;
  close(): Promise<void>;
}

export interface CodexLiveRequestsDeps {
  connect(signal: AbortSignal, onClose: () => void): Promise<CodexAppServer>;
  readOpenThread(threadId: string): Promise<CodexOpenThread | null>;
  schedule?(run: () => void, ms: number): () => void;
  now?(): number;
}

interface ThreadState {
  live?: CodexLiveFact;
  started?: string;
  terminal: Set<string>;
  edges: number;
  marked: boolean;
  rolloutTurn?: string;
  subscribed: boolean;
  recording: boolean;
  prompts: Map<JsonRpcRequest['id'], CodexPrompt>;
  drainedPromptTurn?: string;
  running: boolean;
  retryMs: number;
  cancelRetry?: () => void;
}

interface Connection {
  listed: boolean;
  pendingResumes: number;
  server?: CodexAppServer;
  threads: Map<string, ThreadState>;
}

interface WireStatus {
  type?: unknown;
  activeFlags?: unknown;
}

interface WireTurn {
  id?: unknown;
  status?: unknown;
}

interface WireResume {
  thread?: { status?: WireStatus; turns?: unknown };
  initialTurnsPage?: { data?: unknown } | null;
}

function liveStatus(status: WireStatus | undefined) {
  const active = status?.type === 'active';
  const flags = Array.isArray(status?.activeFlags) ? status.activeFlags : [];
  return { active, waiting: active && flags.length > 0 };
}

function terminalTurns(turns: readonly WireTurn[]): string[] {
  return turns.flatMap((turn) =>
    typeof turn.id === 'string' && TERMINAL_TURNS.has(String(turn.status)) ? [turn.id] : []
  );
}

function openTurn(turns: readonly WireTurn[]): string | undefined {
  const turn = turns.findLast((entry) => entry.status === 'inProgress');
  return typeof turn?.id === 'string' ? turn.id : undefined;
}

const nonEmpty = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function approval(head: string, reason: unknown) {
  const why = nonEmpty(reason);
  return why ? `${head} — ${why}` : head;
}

interface WireQuestion {
  header?: unknown;
  question?: unknown;
  isSecret?: unknown;
}

const PROMPT_TEXT: Record<string, (params: Record<string, unknown>) => string | undefined> = {
  'item/tool/requestUserInput': (params) =>
    (Array.isArray(params.questions) ? (params.questions as WireQuestion[]) : [])
      .flatMap((entry) => nonEmpty(entry.isSecret ? entry.header : entry.question) ?? [])
      .join(' ') || undefined,
  'item/commandExecution/requestApproval': (params) => {
    const command = nonEmpty(params.command);
    return approval(command ? `Approve command: ${command}` : 'Approve command', params.reason);
  },
  'item/fileChange/requestApproval': (params) => approval('Approve file changes', params.reason),
  'item/permissions/requestApproval': (params) => approval('Approve permissions', params.reason),
  'mcpServer/elicitation/request': (params) =>
    nonEmpty(params.message) ?? `${nonEmpty(params.serverName) ?? 'An MCP server'} needs input`,
};

export function codexPromptText(
  method: string,
  params: Record<string, unknown>
): string | undefined {
  return PROMPT_TEXT[method]?.(params);
}

function reconciled(state: ThreadState): boolean {
  const turn = state.rolloutTurn;
  if (turn && state.terminal.has(turn)) return true;
  return state.live?.settled === true && (turn === undefined || state.live.turnId === turn);
}

type Step = 'attach' | 'detach' | 'idle';

function nextStep(state: ThreadState): Step {
  if (state.marked) return 'attach';
  return state.subscribed && !state.live?.waiting ? 'detach' : 'idle';
}

function applyEdge(state: ThreadState, status: WireStatus | undefined) {
  state.edges += 1;
  state.marked = true;
  state.live = {
    ...liveStatus(status),
    ...(state.subscribed && state.started ? { turnId: state.started } : {}),
    settled: false,
  };
}

function applyUnload(state: ThreadState) {
  state.edges += 1;
  state.subscribed = false;
  state.recording = false;
  state.started = undefined;
  state.prompts.clear();
  state.live = { active: false, waiting: false, settled: true };
  if (!reconciled(state)) return;
  state.marked = false;
  state.cancelRetry?.();
  state.cancelRetry = undefined;
}

function applyResume(state: ThreadState, sentAt: number, response: WireResume | null) {
  const thread = response?.thread ?? {};
  const newestFirst = response?.initialTurnsPage?.data;
  const listed = Array.isArray(newestFirst) ? newestFirst.toReversed() : thread.turns;
  const turns = Array.isArray(listed) ? (listed as WireTurn[]) : [];
  for (const id of terminalTurns(turns)) state.terminal.add(id);
  if (state.edges !== sentAt) return;
  const turnId = openTurn(turns);
  state.started = turnId;
  state.live = { ...liveStatus(thread.status), ...(turnId ? { turnId } : {}), settled: true };
}

function advanceWait(boundary: WaitBoundary, now: number, settled: boolean): WaitBoundary {
  return {
    turnId: boundary.turnId,
    wait: Math.max(now, boundary.wait + 1),
    at: settled ? now : undefined,
  };
}

function settleWait(boundary: WaitBoundary, lastSettledWaiting: boolean | undefined, now: number) {
  if (lastSettledWaiting === false) {
    return advanceWait(boundary, now, true);
  }
  return boundary.at === undefined ? { ...boundary, at: now } : boundary;
}

function applyTurn(state: ThreadState, method: string, turn: WireTurn | undefined) {
  if (typeof turn?.id !== 'string') return;
  if (method === 'turn/started' && state.subscribed) {
    state.started = turn.id;
    if (state.live) state.live = { ...state.live, turnId: turn.id };
    return;
  }
  if (method !== 'turn/completed') return;
  if (TERMINAL_TURNS.has(String(turn.status))) state.terminal.add(turn.id);
  if (state.started === turn.id) state.started = undefined;
  if (state.live?.turnId === turn.id) state.live = { ...state.live, turnId: undefined };
}

export async function readCodexOpenThread(
  threadId: string,
  rolloutPath: string
): Promise<CodexOpenThread | null> {
  try {
    const turn = await readOpenCodexTurn(rolloutPath);
    return turn ? { threadId, turnId: turn } : null;
  } catch {
    return { threadId };
  }
}

function defaultSchedule(run: () => void, ms: number) {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

export function createCodexLiveRequests(deps: CodexLiveRequestsDeps): CodexLiveRequests {
  const schedule = deps.schedule ?? defaultSchedule;
  const now = deps.now ?? Date.now;
  const abort = new AbortController();
  const waits = new Map<string, TurnWait>();
  let current: Connection | undefined;
  let connectDelay = FIRST_RETRY_MS;
  let cancelConnect: (() => void) | undefined;

  const thread = (connection: Connection, threadId: string) => {
    let state = connection.threads.get(threadId);
    if (!state) {
      state = {
        terminal: new Set(),
        edges: 0,
        marked: false,
        subscribed: false,
        recording: false,
        prompts: new Map(),
        running: false,
        retryMs: FIRST_RETRY_MS,
      };
      connection.threads.set(threadId, state);
    }
    return state;
  };

  const ambiguous = (server: CodexAppServer, method: string, threadId: string, error: unknown) => {
    if (error instanceof CodexRequestError) return false;
    log.warn('Codex live request got no answer; reconnecting', { method, threadId });
    void server.close();
    return true;
  };

  const rememberTurn = (threadId: string, turnId: string) => {
    const prior = waits.get(threadId);
    if (prior?.boundary.turnId === turnId) return prior;
    const wait: TurnWait = { boundary: { turnId, wait: 0 }, seen: new Set() };
    waits.set(threadId, wait);
    return wait;
  };

  const settle = (state: ThreadState, threadId: string) => {
    const live = state.live;
    if (!live?.settled || !live.active || !live.turnId || state.terminal.has(live.turnId)) return;
    const wait = rememberTurn(threadId, live.turnId);
    for (const [id, prompt] of state.prompts) {
      if (prompt.turnId === live.turnId) wait.seen.add(id);
    }
    if (live.waiting) wait.boundary = settleWait(wait.boundary, wait.lastSettledWaiting, now());
    wait.lastSettledWaiting = live.waiting;
  };

  const resetConnectDelay = (connection: Connection) => {
    if (current === connection && connection.listed && connection.pendingResumes === 0)
      connectDelay = FIRST_RETRY_MS;
  };

  const attach = async (connection: Connection, server: CodexAppServer, threadId: string) => {
    const state = thread(connection, threadId);
    const sentAt = state.edges;
    state.prompts.clear();
    state.drainedPromptTurn = undefined;
    state.recording = true;
    connection.pendingResumes += 1;
    try {
      const response = (await resumeCodexThread(server, {
        threadId,
        initialTurnsPage: LATEST_TURNS,
        config: RELEASE_WRITER_SOON,
      })) as WireResume | null;
      if (current !== connection) return false;
      state.subscribed = true;
      applyResume(state, sentAt, response);
    } catch (error) {
      if (ambiguous(server, 'thread/resume', threadId, error)) return false;
    }
    connection.pendingResumes -= 1;
    resetConnectDelay(connection);
    if (reconciled(state)) {
      state.marked = false;
      if (state.edges === sentAt) settle(state, threadId);
      state.retryMs = FIRST_RETRY_MS;
      return true;
    }
    state.cancelRetry = schedule(() => kick(connection, threadId), state.retryMs);
    state.retryMs = Math.min(state.retryMs * 2, MAX_RETRY_MS);
    return false;
  };

  const detach = async (connection: Connection, server: CodexAppServer, threadId: string) => {
    const state = thread(connection, threadId);
    state.recording = false;
    state.prompts.clear();
    try {
      await server.call('thread/unsubscribe', { threadId });
    } catch (error) {
      if (ambiguous(server, 'thread/unsubscribe', threadId, error)) return false;
    }
    if (current !== connection) return false;
    state.subscribed = false;
    state.started = undefined;
    return true;
  };

  const kick = (connection: Connection, threadId: string) => {
    const state = thread(connection, threadId);
    state.cancelRetry?.();
    state.cancelRetry = undefined;
    if (state.running) return;
    state.running = true;
    void (async () => {
      try {
        for (;;) {
          const server = connection.server;
          const step = nextStep(state);
          if (current !== connection || !server || step === 'idle') return;
          const proceed =
            step === 'attach'
              ? await attach(connection, server, threadId)
              : await detach(connection, server, threadId);
          if (!proceed) return;
        }
      } finally {
        state.running = false;
      }
    })();
  };

  const mark = (connection: Connection, threadId: string, rolloutTurn?: string) => {
    const state = thread(connection, threadId);
    state.marked = true;
    if (rolloutTurn !== undefined) state.rolloutTurn = rolloutTurn;
    kick(connection, threadId);
  };

  const notify = (connection: Connection, message: JsonRpcNotification) => {
    const params = message.params as
      | { threadId?: unknown; status?: WireStatus; turn?: WireTurn; requestId?: unknown }
      | undefined;
    if (current !== connection || typeof params?.threadId !== 'string') return;
    const state = thread(connection, params.threadId);
    if (message.method === 'serverRequest/resolved') {
      const { requestId } = params;
      if (typeof requestId !== 'string' && typeof requestId !== 'number') return;
      const prompt = state.prompts.get(requestId);
      state.prompts.delete(requestId);
      if (prompt && ![...state.prompts.values()].some((entry) => entry.turnId === prompt.turnId)) {
        state.drainedPromptTurn = prompt.turnId;
      }
    } else if (message.method === 'thread/status/changed' && params.status?.type === 'notLoaded') {
      applyUnload(state);
    } else if (message.method === 'thread/status/changed') {
      applyEdge(state, params.status);
      kick(connection, params.threadId);
    } else {
      applyTurn(state, message.method, params.turn);
      if (message.method === 'turn/started' && state.subscribed && state.started) {
        rememberTurn(params.threadId, state.started);
      }
    }
  };

  const record = (connection: Connection, request: JsonRpcRequest) => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    if (current !== connection || typeof params.threadId !== 'string') return;
    const state = thread(connection, params.threadId);
    const text = codexPromptText(request.method, params);
    if (!state.recording || typeof params.turnId !== 'string' || text === undefined) return;
    const turnId = params.turnId;
    const prior = waits.get(params.threadId);
    const knownTurn = state.started ?? state.rolloutTurn;
    const wait =
      knownTurn === turnId || (!knownTurn && !prior)
        ? rememberTurn(params.threadId, turnId)
        : prior;
    if (wait?.boundary.turnId === turnId) {
      if (state.drainedPromptTurn === turnId && !wait.seen.has(request.id)) {
        const settled =
          !state.marked &&
          state.live?.settled === true &&
          state.live.waiting &&
          state.live.turnId === turnId;
        wait.boundary = advanceWait(wait.boundary, now(), settled);
      }
      wait.seen.add(request.id);
    }
    if (state.drainedPromptTurn === turnId) state.drainedPromptTurn = undefined;
    state.prompts.delete(request.id);
    state.prompts.set(request.id, { turnId, text });
  };

  const markLoaded = async (connection: Connection, server: CodexAppServer) => {
    let cursor: unknown = null;
    do {
      const page = (await server.call('thread/loaded/list', cursor ? { cursor } : {})) as {
        data?: unknown;
        nextCursor?: unknown;
      } | null;
      const ids = Array.isArray(page?.data) ? page.data.filter((id) => typeof id === 'string') : [];
      for (const threadId of ids) {
        const open = await deps
          .readOpenThread(threadId)
          .catch((): CodexOpenThread => ({ threadId }));
        if (open && current === connection) mark(connection, open.threadId, open.turnId);
      }
      cursor = page?.nextCursor;
    } while (typeof cursor === 'string' && current === connection);
  };

  const drop = (connection: Connection) => {
    if (current !== connection) return;
    current = undefined;
    for (const state of connection.threads.values()) state.cancelRetry?.();
    connection.threads.clear();
    retryConnect();
  };

  const retryConnect = () => {
    if (abort.signal.aborted) return;
    cancelConnect = schedule(start, connectDelay);
    connectDelay = Math.min(connectDelay * 2, MAX_RETRY_MS);
  };

  function start() {
    cancelConnect = undefined;
    if (abort.signal.aborted) return;
    const connection: Connection = { threads: new Map(), listed: false, pendingResumes: 0 };
    current = connection;
    deps
      .connect(abort.signal, () => drop(connection))
      .then(
        async (server) => {
          if (abort.signal.aborted || current !== connection) return void server.close();
          connection.server = server;
          server.onNotification?.((message) => notify(connection, message));
          server.onRequest?.((request) => record(connection, request));
          try {
            await markLoaded(connection, server);
            connection.listed = true;
            resetConnectDelay(connection);
          } catch (error) {
            if (!ambiguous(server, 'thread/loaded/list', '', error))
              log.warn('Could not list open Codex threads', error);
          }
        },
        (error) => {
          if (current !== connection) return;
          current = undefined;
          if (!abort.signal.aborted && connectDelay === FIRST_RETRY_MS)
            log.warn('Codex live requests could not connect', error);
          retryConnect();
        }
      );
  }

  start();
  return {
    facts(threadId) {
      const state = current?.server ? current.threads.get(threadId) : undefined;
      const boundary = waits.get(threadId)?.boundary;
      return {
        ...(state?.live ? { live: { ...state.live } } : {}),
        terminal: new Set(state?.terminal),
        prompts: [...(state?.prompts.values() ?? [])],
        reconciling: state?.marked ?? false,
        ...(boundary ? { waitBoundary: boundary } : {}),
      };
    },
    reconcile(threadId, rolloutTurn) {
      if (current?.server) mark(current, threadId, rolloutTurn);
    },
    async close() {
      abort.abort();
      cancelConnect?.();
      const connection = current;
      current = undefined;
      for (const state of connection?.threads.values() ?? []) state.cancelRetry?.();
      waits.clear();
      await connection?.server?.close();
    },
  };
}
