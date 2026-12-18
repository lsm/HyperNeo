import { existsSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { JsonRpcNotification, JsonRpcRequest } from '@hyperneo/shared';
import WebSocket from 'ws';
import { Logger } from '../logger.ts';
import { WORKER_COMPACTION_TIMEOUT_MS } from './worker-compaction.ts';
import { ProcessJsonRpcTransport } from '../process-json-rpc.ts';
import { selectCodexConfiguration } from './codex-start-configuration.ts';

const log = new Logger('codex-send');
const CALL_TIMEOUT_MS = 30_000;
const CLOSE_RETENTION_MS = 30 * 60_000;
const CONNECT_DEADLINE_MS = 60_000;

export class CodexRequestError extends Error {
  constructor(
    message: string,
    readonly rejection: unknown
  ) {
    super(message);
  }
}

export class CodexConnectError extends Error {}

export interface CodexSocketFile {
  exists: boolean;
  target?: string;
}

export function codexConnectError(
  socketPath: string,
  cause: unknown,
  socket: CodexSocketFile
): CodexConnectError {
  const detail =
    socket.exists === false && socket.target
      ? `it points to ${socket.target}, which no longer exists`
      : socket.exists === false
        ? 'there is no socket file there'
        : cause instanceof Error
          ? cause.message
          : typeof (cause as { message?: unknown } | null)?.message === 'string'
            ? (cause as { message: string }).message
            : String(cause);
  return new CodexConnectError(
    `Could not connect to the Codex app-server at ${socketPath}: ${detail}`,
    { cause }
  );
}

function readCodexSocketFile(socketPath: string): CodexSocketFile {
  let target: string | undefined;
  try {
    target = readlinkSync(socketPath);
  } catch {
    target = undefined;
  }
  return { exists: existsSync(socketPath), ...(target ? { target } : {}) };
}

export interface CodexAppServer {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  close(): void | Promise<void>;
  onNotification?(listener: (notification: JsonRpcNotification) => void): () => void;
  onRequest?(listener: (request: JsonRpcRequest) => void): () => void;
  selectConfiguration?: (
    request: Parameters<typeof selectCodexConfiguration>[0]
  ) => ReturnType<typeof selectCodexConfiguration>;
}

export function syncOnCodexTurns(server: CodexAppServer, sync: () => void): CodexAppServer {
  server.onNotification?.(({ method }) => {
    if (method === 'turn/started' || method === 'turn/completed') sync();
  });
  return server;
}

export async function compactCodexThread(
  server: CodexAppServer,
  threadId: string,
  idle?: () => Promise<boolean>,
  finished?: (turnId?: string) => Promise<boolean>
): Promise<string | null> {
  if (!server.onNotification) return null;
  await server.call('thread/resume', { threadId });
  if (idle && !(await idle())) return null;
  let complete!: (turnId: string | null) => void;
  const completed = new Promise<string | null>((resolve) => {
    complete = resolve;
  });
  let startedTurn: unknown;
  let compactedTurn: unknown;
  const unsubscribe = server.onNotification((message) => {
    const params = message.params as
      | {
          threadId?: unknown;
          turnId?: unknown;
          turn?: { id?: unknown; status?: unknown };
          item?: { type?: unknown };
        }
      | undefined;
    if (params?.threadId !== threadId) return;
    if (message.method === 'turn/started') startedTurn ??= params.turn?.id;
    if (
      (!params.turnId || params.turnId === startedTurn) &&
      (message.method === 'thread/compacted' ||
        (message.method === 'item/completed' && params.item?.type === 'contextCompaction'))
    )
      compactedTurn = params.turnId ?? startedTurn;
    if (
      message.method === 'turn/completed' &&
      typeof startedTurn === 'string' &&
      params.turn?.id === startedTurn
    )
      complete(
        params.turn.status === 'completed' && compactedTurn === startedTurn ? startedTurn : null
      );
  });
  const timeout = setTimeout(() => complete(null), WORKER_COMPACTION_TIMEOUT_MS);
  try {
    await server.call('thread/compact/start', { threadId });
    if (!finished) return await completed;
    for (;;) {
      const result = await Promise.race([
        completed,
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
      ]);
      if (result !== undefined) return result;
      if (await finished(typeof startedTurn === 'string' ? startedTurn : undefined)) return null;
    }
  } finally {
    clearTimeout(timeout);
    unsubscribe();
  }
}

export function codexCommand() {
  return (
    process.env.CODEX_CLI_PATH ??
    [homedir(), '']
      .flatMap((root) => [
        join(root, '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),
        join(root, '/Applications/Codex.app/Contents/Resources/codex'),
      ])
      .find(existsSync) ??
    'codex'
  );
}

export class CodexBootstrapError extends Error {}

export async function startCodexBootstrapServer(
  command = codexCommand(),
  onNotification?: (notification: JsonRpcNotification) => void,
  onExit?: () => void
): Promise<CodexAppServer> {
  let endInput = () => {};
  let resolveExit = () => {};
  let closing: Promise<void> | undefined;
  let startupStderr = '';
  let initialized = false;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const listeners = new Set<(notification: JsonRpcNotification) => void>();
  const transport = new ProcessJsonRpcTransport({
    command,
    args: ['app-server', '--listen', 'stdio://'],
    requestTimeoutMs: CALL_TIMEOUT_MS,
    onStderr: (text) => {
      if (initialized) log.warn('Codex app-server stderr:', text.trimEnd());
      else startupStderr = (startupStderr + text).trimStart().slice(0, 4096);
    },
    onNotification: (notification) => {
      onNotification?.(notification);
      for (const listener of listeners) listener(notification);
    },
    onProcessSpawn: (child) => {
      endInput = () => child.stdin?.end();
    },
    onExit: () => {
      resolveExit();
      onExit?.();
    },
  });
  const server: CodexAppServer = {
    onNotification: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    call: async (method, params) => {
      const response = await transport.sendRequest(method, params);
      if ('error' in response)
        throw new CodexRequestError(`${method}: ${response.error.message}`, response.error);
      return response.result;
    },
    close: () =>
      (closing ??= (async () => {
        const timer = setTimeout(() => {
          void transport.close();
        }, 5_000);
        try {
          endInput();
          await exited;
          await transport.close();
        } finally {
          clearTimeout(timer);
        }
      })()),
  };
  try {
    await server.call('initialize', {
      clientInfo: { name: 'hyperneo', title: 'HyperNeo', version: '1' },
      capabilities: { experimentalApi: true },
    });
    transport.sendNotification('initialized', {});
    initialized = true;
    return server;
  } catch (error) {
    await server.close();
    const diagnostic = startupStderr.split(/\r?\n/, 1)[0]?.trim().slice(0, 640);
    const reason = error instanceof Error ? error.message : String(error);
    const detail =
      diagnostic ||
      (reason === 'JSON-RPC process exited' ? 'The process exited before responding.' : reason);
    throw new CodexBootstrapError(`Could not start Codex CLI at "${command}". ${detail}`, {
      cause: error,
    });
  }
}

type Pending = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

export async function connectRecoveredCodexAppServer(
  connect: (signal: AbortSignal) => Promise<CodexAppServer>,
  recover: () => Promise<boolean>,
  signal?: AbortSignal,
  deadlineMs = CONNECT_DEADLINE_MS
): Promise<CodexAppServer> {
  const controller = new AbortController();
  const bounded = controller.signal;
  const stop = () => controller.abort(signal?.reason);
  const timer = setTimeout(
    () =>
      controller.abort(
        new CodexConnectError(`Codex app-server connect timed out after ${deadlineMs / 1000} s`)
      ),
    deadlineMs
  );
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await untilAborted(connect(bounded), bounded);
  } catch (error) {
    if (bounded.aborted) throw bounded.reason;
    if (!(error instanceof CodexConnectError) || !(await untilAborted(recover(), bounded)))
      throw error;
    return await untilAborted(connect(bounded), bounded);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

function serverRequest(message: {
  id?: unknown;
  method?: unknown;
  params?: unknown;
}): JsonRpcRequest | undefined {
  if (typeof message.method !== 'string') return undefined;
  if (typeof message.id !== 'number' && typeof message.id !== 'string') return undefined;
  return { jsonrpc: '2.0', id: message.id, method: message.method, params: message.params };
}

export function connectCodexAppServer(
  socketPath: string,
  maxCloseRetentionMs = CLOSE_RETENTION_MS,
  connection: { signal?: AbortSignal; onClose?: () => void } = {}
): Promise<CodexAppServer> {
  return new Promise((resolve, reject) => {
    const { signal, onClose } = connection;
    if (signal?.aborted) return reject(signal.reason);
    const socket = new WebSocket(`ws+unix://${socketPath}:/`);
    let connected = false;
    const abort = () => {
      socket.terminate();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    const pending = new Map<number, Pending>();
    const listeners = new Set<(notification: JsonRpcNotification) => void>();
    const requestListeners = new Set<(request: JsonRpcRequest) => void>();
    let nextId = 1;
    let closing = false;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const turns = new Map<string, { id: string; releasing: boolean }>();
    const completed = new Set<string>();
    const closeIfReleased = () => {
      if (closing && !turns.size) {
        clearTimeout(closeTimer);
        socket.close();
      }
    };
    const release = (threadId: string, expired = false) => {
      const turn = turns.get(threadId);
      if (!turn || turn.releasing || (!expired && !completed.has(`${threadId}/${turn.id}`))) return;
      turn.releasing = true;
      void call('thread/unsubscribe', { threadId })
        .then(
          (result) =>
            log.warn('work.send app-server unsubscribed', {
              threadId,
              turnId: turn.id,
              result,
              idleGraceMinutes: 30,
              reason: expired ? 'close-retention-expired' : 'turn-completed',
            }),
          (error) =>
            log.warn('work.send app-server unsubscribe failed', {
              threadId,
              turnId: turn.id,
              reason: String(error),
            })
        )
        .finally(() => {
          turns.delete(threadId);
          closeIfReleased();
        });
    };
    const call = async (method: string, params: Record<string, unknown>) => {
      const result = await new Promise<unknown>((resolveCall, rejectCall) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectCall(new Error(`${method} got no answer from the Codex app-server.`));
        }, CALL_TIMEOUT_MS);
        pending.set(id, { method, resolve: resolveCall, reject: rejectCall, timer });
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
      const turn = result as { turn?: { id?: string } } | null;
      if (
        method === 'turn/start' &&
        typeof params.threadId === 'string' &&
        typeof turn?.turn?.id === 'string'
      ) {
        turns.set(params.threadId, { id: turn.turn.id, releasing: false });
        release(params.threadId);
      }
      return result;
    };
    socket.on('message', (data) => {
      let message: {
        id?: unknown;
        result?: unknown;
        error?: unknown;
        method?: string;
        params?: { threadId?: string; turn?: { id?: string } };
      };
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (
        message.method === 'turn/completed' &&
        typeof message.params?.threadId === 'string' &&
        typeof message.params.turn?.id === 'string'
      ) {
        completed.add(`${message.params.threadId}/${message.params.turn.id}`);
        release(message.params.threadId);
      } else if (message.method === 'turn/completed') {
        log.warn('work.send app-server completion unrecognized', {
          hasThreadId: typeof message.params?.threadId === 'string',
          hasTurnId: typeof message.params?.turn?.id === 'string',
          trackedTurns: turns.size,
        });
      }
      const request = serverRequest(message);
      if (request) {
        for (const listener of requestListeners) listener(request);
        return;
      }
      if (typeof message.method === 'string' && message.id === undefined) {
        const notification: JsonRpcNotification = {
          jsonrpc: '2.0',
          method: message.method,
          params: message.params,
        };
        for (const listener of listeners) listener(notification);
      }
      const waiting = typeof message.id === 'number' ? pending.get(message.id) : undefined;
      if (!waiting || typeof message.id !== 'number') return;
      pending.delete(message.id);
      clearTimeout(waiting.timer);
      if (message.error !== undefined) {
        waiting.reject(
          new CodexRequestError(
            `${waiting.method}: ${JSON.stringify(message.error)}`,
            message.error
          )
        );
      } else {
        waiting.resolve(message.result);
      }
    });
    socket.on('close', () => {
      signal?.removeEventListener('abort', abort);
      if (connected) onClose?.();
      clearTimeout(closeTimer);
      turns.clear();
      completed.clear();
      for (const waiting of pending.values()) {
        clearTimeout(waiting.timer);
        waiting.reject(new Error('The Codex app-server closed the connection.'));
      }
      pending.clear();
    });
    socket.on('error', (cause) =>
      reject(codexConnectError(socketPath, cause, readCodexSocketFile(socketPath)))
    );
    socket.on('open', async () => {
      try {
        await call('initialize', {
          clientInfo: { name: 'hyperneo', title: 'HyperNeo', version: '1' },
          capabilities: { experimentalApi: true },
        });
        socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }));
        signal?.removeEventListener('abort', abort);
        connected = true;
        resolve({
          call,
          onNotification: (listener) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
          onRequest: (listener) => {
            requestListeners.add(listener);
            return () => {
              requestListeners.delete(listener);
            };
          },
          close: () => {
            if (!closing && turns.size) {
              closeTimer = setTimeout(() => {
                log.warn('work.send app-server close retention expired', {
                  maxCloseRetentionMs,
                  threadIds: [...turns.keys()],
                });
                for (const threadId of turns.keys()) release(threadId, true);
              }, maxCloseRetentionMs);
              closeTimer.unref?.();
            }
            closing = true;
            closeIfReleased();
          },
          selectConfiguration: (request) => selectCodexConfiguration(request, { call }),
        });
      } catch (error) {
        socket.close();
        reject(error);
      }
    });
  });
}
