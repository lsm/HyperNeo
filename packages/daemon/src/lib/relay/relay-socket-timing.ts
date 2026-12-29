import { emitStructuredLogEvent } from '../logger.ts';

const PROBE_INTERVAL_MS = 10_000;
const PROBE_DEADLINE_MS = 5_000;
const SLOW_PROBE_MS = 500;
let nextLink = 0;

export function openMeasuredRelaySocket(url: string): WebSocket {
  const socket = new WebSocket(url);
  if (!('ping' in socket) || typeof socket.ping !== 'function') return socket;
  const ping = socket.ping.bind(socket);
  const link = ++nextLink;
  const dialedAt = performance.now();
  let probe = 0;
  let pending:
    | { token: string; sentAt: number; deadline: ReturnType<typeof setTimeout> }
    | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;

  function record(message: string, value: number, level: 'info' | 'debug' | 'warn') {
    emitStructuredLogEvent({
      level,
      source: 'logger',
      module: 'hyperneo:daemon:relay-socket',
      args: [message],
      metadata: { link, milliseconds: Math.round(value) },
    });
  }

  function measure() {
    if (socket.readyState !== WebSocket.OPEN || pending) return;
    const token = String(++probe);
    const sentAt = performance.now();
    const deadline = setTimeout(() => {
      pending = undefined;
      record('relay.socket.pong_timeout', performance.now() - sentAt, 'warn');
    }, PROBE_DEADLINE_MS).unref();
    pending = { token, sentAt, deadline };
    try {
      ping(token);
    } catch {
      clearTimeout(deadline);
      pending = undefined;
    }
  }

  socket.addEventListener(
    'open',
    () => {
      record('relay.socket.open', performance.now() - dialedAt, 'info');
      measure();
      interval = setInterval(measure, PROBE_INTERVAL_MS).unref();
    },
    { once: true }
  );
  socket.addEventListener('pong', (event) => {
    const echo = (event as MessageEvent<unknown>).data;
    if (!pending || !Buffer.isBuffer(echo) || echo.toString() !== pending.token) return;
    const elapsed = performance.now() - pending.sentAt;
    clearTimeout(pending.deadline);
    pending = undefined;
    record('relay.socket.rtt', elapsed, probe === 1 || elapsed >= SLOW_PROBE_MS ? 'info' : 'debug');
  });
  socket.addEventListener(
    'close',
    () => {
      clearInterval(interval);
      clearTimeout(pending?.deadline);
      if (!interval) record('relay.socket.dial_closed', performance.now() - dialedAt, 'info');
    },
    { once: true }
  );
  return socket;
}
