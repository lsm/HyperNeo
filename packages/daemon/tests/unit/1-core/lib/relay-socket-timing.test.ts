import { subscribeToStructuredLogs } from '@hyperneo/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openMeasuredRelaySocket } from '../../../../src/lib/relay/relay-socket-timing.ts';

class PingingSocket extends EventTarget {
  static OPEN = 1;
  readyState = PingingSocket.OPEN;
  binaryType = 'nodebuffer';
  answers = true;

  ping(token: string) {
    if (!this.answers) return;
    const bytes = Buffer.from(token);
    const data = this.binaryType === 'arraybuffer' ? Uint8Array.from(bytes).buffer : bytes;
    setTimeout(() => this.dispatchEvent(new MessageEvent('pong', { data })), 40);
  }
}

describe('openMeasuredRelaySocket', () => {
  let messages: unknown[];
  let unsubscribe: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', PingingSocket);
    messages = [];
    unsubscribe = subscribeToStructuredLogs(({ module, message, metadata }) => {
      if (module === 'hyperneo:daemon:relay-socket')
        messages.push([message, metadata?.milliseconds]);
    });
  });

  afterEach(() => {
    unsubscribe();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function open(socket: WebSocket, binaryType: string, answers = true) {
    Object.assign(socket, { binaryType, answers });
    socket.dispatchEvent(new Event('open'));
  }

  it.each(['arraybuffer', 'nodebuffer'])('times a pong delivered as %s', (binaryType) => {
    const socket = openMeasuredRelaySocket('wss://relay.example');
    open(socket, binaryType);
    vi.advanceTimersByTime(6_000);
    socket.dispatchEvent(new Event('close'));

    expect(messages).toEqual([
      ['relay.socket.open', 0],
      ['relay.socket.rtt', 40],
    ]);
  });

  it('reports a pong that never arrives', () => {
    const socket = openMeasuredRelaySocket('wss://relay.example');
    open(socket, 'arraybuffer', false);
    vi.advanceTimersByTime(6_000);
    socket.dispatchEvent(new Event('close'));

    expect(messages).toEqual([
      ['relay.socket.open', 0],
      ['relay.socket.pong_timeout', 5_000],
    ]);
  });
});
