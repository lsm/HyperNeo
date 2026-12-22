import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRelayLink } from '../../../../src/lib/relay/relay-link.ts';

class RelaySocket {
  readyState: number = WebSocket.OPEN;
  onmessage?: (event: MessageEvent) => void;
  onclose?: (event: CloseEvent) => void;
  bufferedAmount = 0;
  binaryType = '';
  messages: string[] = [];

  send(message: string) {
    this.messages.push(message);
  }

  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.onclose?.(new CloseEvent('close', { code: 1012 }));
  }

  receive(message: object) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}

function relayFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const endpoint = createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32))
    .digest();
  const connections: RelaySocket[] = [];
  const options = {
    dial() {
      const socket = new RelaySocket();
      connections.push(socket);
      return socket as unknown as WebSocket;
    },
    endpoint,
    signingKey: privateKey,
    staticSeed: randomBytes(32),
    pin: () => undefined,
    attach: () => {
      throw new Error('unexpected peer');
    },
  };
  return { options, connections, endpoint, publicKey };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startRelayLink', () => {
  it('signs the current relay challenge and signs a fresh challenge after disconnect', async () => {
    const { options, connections, endpoint, publicKey } = relayFixture();
    const onStatus = vi.fn();
    const stop = startRelayLink({ ...options, onStatus });
    expect(onStatus).toHaveBeenLastCalledWith({ state: 'connecting' });
    for (let i = 0; i < 2; i += 1) {
      const challenge = randomBytes(32);
      connections[i].receive({ type: 'challenge', challenge: challenge.toString('hex') });
      const message = JSON.parse(connections[i].messages[0]);
      expect(message.type).toBe('authenticate');
      expect(message.endpoint_id).toBe(endpoint.toString('hex'));
      const payload = Buffer.concat([Buffer.from('relay-v0/connect\0'), endpoint, challenge]);
      expect(verify(null, payload, publicKey, Buffer.from(message.signature, 'hex'))).toBe(true);
      connections[i].receive({ type: 'ready' });
      expect(onStatus).toHaveBeenLastCalledWith({ state: 'connected' });
      connections[i].close();
      expect(onStatus).toHaveBeenLastCalledWith({
        state: 'retrying',
        lastError: 'Relay disconnected (code 1012).',
      });
      await vi.advanceTimersByTimeAsync(500);
    }
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connections).toHaveLength(3);
  });

  it('ignores peer-level errors on a ready socket and stops after endpoint revocation', async () => {
    const { options, connections } = relayFixture();
    const onStatus = vi.fn();
    const stop = startRelayLink({ ...options, onStatus });
    connections[0].receive({ type: 'challenge', challenge: randomBytes(32).toString('hex') });
    connections[0].receive({ type: 'ready' });
    connections[0].receive({ type: 'error', code: 'pair_not_allowed' });
    connections[0].receive({ type: 'error', code: 'revoked' });
    await vi.advanceTimersByTimeAsync(500);
    expect(connections).toHaveLength(1);
    expect(onStatus).toHaveBeenLastCalledWith({ state: 'connected' });
    connections[0].close();
    await vi.advanceTimersByTimeAsync(500);
    connections[1].receive({ type: 'error', code: 'revoked' });
    expect(onStatus).toHaveBeenLastCalledWith({
      state: 'offline',
      lastError: 'The Relay endpoint was revoked.',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connections).toHaveLength(2);
    stop();
  });

  it('backs off when the dial itself throws', async () => {
    const attempted = vi.fn(() => {
      throw new Error('cannot dial');
    });
    const { privateKey } = generateKeyPairSync('ed25519');
    const stop = startRelayLink({
      dial: attempted,
      endpoint: Buffer.alloc(32),
      signingKey: privateKey,
      staticSeed: randomBytes(32),
      pin: () => undefined,
      attach: () => {
        throw new Error('unexpected peer');
      },
    });
    expect(attempted).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(attempted).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempted).toHaveBeenCalledTimes(2);
    stop();
  });
});
