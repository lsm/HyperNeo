import superpipe, { type PipelineAPI } from 'superpipe';
import type { RuntimeSocket, RuntimeWebSocketHandler } from '../runtime-server/types.ts';
import { emitStructuredLogEvent, Logger } from '../logger.ts';
import { decideTunnelHeader, encodeTunnelMessage, TunnelReader } from './tunnel-frames.ts';

const log = new Logger('relay-phone');

export type RelayPin = {
  peer: Uint8Array;
  credential: Uint8Array;
  host: string;
  deviceId: string | null;
  target: 'code' | 'ticket' | null;
};
export type RelayFlow = {
  current(): Promise<RelayPin | undefined>;
  canWrite(): boolean;
  send(frame: Uint8Array): Promise<void>;
  close(): void;
};
type Auth<T> = { value: T } | { reason: 'refused' | 'retry' };
type Type = 1 | 2 | 3 | 4;
type Check<T> = (token: unknown) => Promise<Auth<T>>;
export type RelayTunnelHandlers<T> = {
  authenticate(credential: string, pin: RelayPin): Promise<Auth<T>>;
  handlers: Pick<RuntimeWebSocketHandler<T>, 'open' | 'close'> & {
    message(socket: RuntimeSocket<T>, body: string, receivedAt: number): void | Promise<void>;
  };
  http(
    peer: string,
    credential: string | undefined,
    type: 1 | 4,
    body: string,
    pin: RelayPin
  ): Promise<{ type: 1 | 4; body: string } | undefined>;
};
const openSession = (superpipe({})('relay.session.open') as PipelineAPI)
  .input(['body', 'check', 'register'])
  .pipe(JSON.parse, 'body', 'token')
  .pipe((token: unknown, check: Check<unknown>) => check(token), ['token', 'check'], 'result:auth')
  .pipe(
    (data: unknown, register: (data: unknown) => Promise<void>) => register(data),
    ['auth', 'register'],
    'opened'
  )
  .endAsync('opened') as <T>(
  body: string,
  authorize: Check<T>,
  register: (data: T) => Promise<void>
) => Promise<unknown>;
const budget = 92 * 1024 * 1024 - 65_535 - 72;
function methodOf(body: string): string | undefined {
  try {
    const { method } = JSON.parse(body);
    return typeof method === 'string' ? method : undefined;
  } catch {
    return undefined;
  }
}
function mark(message: string, metadata: Record<string, unknown>) {
  emitStructuredLogEvent({
    level: 'info',
    source: 'logger',
    module: 'hyperneo:daemon:relay-phone',
    args: [message],
    metadata,
  });
}
type Peer = { bytes: number; canWrite(): boolean; flush(): boolean; close(): void };
export function createRelayTunnel<T>(options: RelayTunnelHandlers<T>) {
  const peers = new Set<Peer>();
  const waiting = new Set<Peer>();
  let retained = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function drain() {
    timer = undefined;
    for (const peer of waiting) {
      if (!peer.canWrite()) continue;
      waiting.delete(peer);
      if (peer.flush()) {
        waiting.add(peer);
        timer = setTimeout(drain, 0);
        return;
      }
    }
    if (waiting.size) timer ??= setTimeout(drain, 10);
  }
  return {
    attach(id: string, flow: RelayFlow) {
      const output: Buffer[] = [];
      const input: { frame: Buffer; at: number }[] = [];
      let previous = { method: undefined as string | undefined, ms: 0, end: 0 };
      const waits = { messages: 0, waited: 0, totalMs: 0, maxMs: 0 };
      let offset = 0;
      let refused = false;
      let socket: RuntimeSocket<T> | undefined;
      let credential: string | undefined;
      let partial: ReturnType<typeof setTimeout> | undefined;
      let stalled: ReturnType<typeof setTimeout> | undefined;
      const peer: Peer = {
        bytes: 0,
        canWrite: flow.canWrite,
        close: flow.close,
        flush() {
          const frame = output[0];
          if (!frame) return false;
          try {
            const chunk = frame.subarray(offset, offset + 65_502);
            const sent = flow.send(chunk);
            offset += chunk.length;
            if (offset === frame.length) {
              output.shift();
              offset = 0;
              account(-frame.length);
            }
            clearTimeout(stalled);
            stalled = output.length ? setTimeout(flow.close, 30_000) : undefined;
            if (refused && !output.length) void sent.then(flow.close);
            return output.length > 0;
          } catch {
            flow.close();
            return false;
          }
        },
      };
      peers.add(peer);
      function account(bytes: number) {
        if (!peers.has(peer)) return false;
        while (retained + bytes > budget) {
          let largest = peer;
          for (const candidate of peers) if (candidate.bytes > largest.bytes) largest = candidate;
          largest.close();
          if (largest === peer) return false;
        }
        retained += bytes;
        peer.bytes += bytes;
        return true;
      }
      const phase = () => (socket ? 'authenticated' : 'unauthenticated');
      function queue(type: Type, body: string) {
        if (!peers.has(peer)) return 0;
        const bytes = Buffer.byteLength(body);
        if ('reason' in decideTunnelHeader(phase(), 'toPhone', type, bytes)) {
          flow.close();
          return 0;
        }
        if (!account(bytes + 5)) return 0;
        output.push(encodeTunnelMessage(type, body));
        stalled ??= setTimeout(flow.close, 30_000);
        waiting.add(peer);
        timer ??= setTimeout(drain, 0);
        return bytes;
      }
      async function dispatch(type: Type, body: string, receivedAt: number) {
        const pin = await flow.current();
        if (!peers.has(peer) || !pin) throw new Error('session closed');
        if (type === 3 && socket) return options.handlers.message(socket, body, receivedAt);
        if (type === 1 || type === 4) {
          const reply = await options.http(id, credential, type, body, pin);
          if (!reply) throw new Error('request not allowed');
          return void queue(reply.type, reply.body);
        }
        await openSession(
          body,
          async (token) => {
            if (typeof token !== 'string') throw new Error('Invalid relay credential');
            const auth = await options.authenticate(token, pin);
            if ('value' in auth) credential = token;
            if ('reason' in auth) {
              if (auth.reason === 'refused') {
                queue(2, '{"refused":true}');
                refused = true;
              } else flow.close();
            }
            return auth;
          },
          async (data) => {
            const current = await flow.current();
            if (!peers.has(peer) || !current || current.deviceId !== pin.deviceId)
              return flow.close();
            queue(2, '{"ok":true}');
            if (!peers.has(peer)) return;
            socket = {
              data,
              get readyState() {
                return peers.has(peer) ? 1 : 3;
              },
              send: (message) => queue(3, message),
              close: flow.close,
            };
            await options.handlers.open?.(socket);
          }
        );
        if (refused) throw new Error('credential refused');
      }
      const reader = new TunnelReader(
        (type, bytes) => decideTunnelHeader(phase(), 'toDaemon', type, bytes),
        account,
        async (type, body, bytes, more) => {
          clearTimeout(partial);
          partial = undefined;
          const start = performance.now();
          const receivedAt = input[0]?.at;
          if (receivedAt === undefined) return;
          if (type === 3) markWait(Math.round(previous.end - receivedAt), body);
          await dispatch(type, body, receivedAt);
          const end = performance.now();
          const queued = more || input.length > 1;
          const method = !queued ? undefined : type === 3 ? methodOf(body) : `http ${type}`;
          previous = { method, ms: Math.round(end - start), end };
          account(-bytes);
        }
      );
      function markWait(waitMs: number, body: string) {
        waits.messages++;
        if (waitMs <= 0) return;
        waits.waited++;
        waits.totalMs += waitMs;
        waits.maxMs = Math.max(waits.maxMs, waitMs);
        mark('Relay hub message waited', {
          waitMs,
          method: methodOf(body),
          behind: previous.method,
          behindMs: previous.ms,
        });
      }
      async function consume() {
        try {
          while (peers.has(peer) && !refused && input.length) {
            const { frame } = input[0];
            await reader.read(frame);
            input.shift();
            account(-frame.length);
            if (reader.partial) partial ??= setTimeout(flow.close, 60_000);
          }
        } catch (error) {
          if (refused || !peers.has(peer)) return;
          log.warn('Relay ended a phone session', socket ? error : 'before sign-in');
          flow.close();
        }
      }
      return {
        receive(frame: Buffer) {
          if (refused || !account(frame.length)) return;
          input.push({ frame, at: performance.now() });
          if (input.length === 1) void consume();
        },
        close() {
          peers.delete(peer);
          waiting.delete(peer);
          retained -= peer.bytes;
          input.length = output.length = 0;
          if (waits.messages) mark('Relay hub message waits', waits);
          clearTimeout(partial);
          clearTimeout(stalled);
          if (socket) void options.handlers.close?.(socket);
        },
      };
    },
  };
}
