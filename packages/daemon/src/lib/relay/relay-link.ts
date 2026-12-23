import type { KeyObject } from 'node:crypto';
import { replySession } from 'hyperneo-relay';
import { challengeResponse, readRelayEnvelope, relayEnvelope } from './relay-wire.ts';

const socketCap = 4 * 1024 * 1024;
export type RelayPin = {
  peer: Uint8Array;
  credential: Uint8Array;
  host: string;
  deviceId: string | null;
  target: 'code' | 'ticket' | null;
};
type Session = Awaited<ReturnType<typeof replySession>>['session'];
type Phone = { receive(frame: Buffer): void; close(): void };
type Peer = { phone: Phone; close(notify?: boolean): void };
type Outbound = string | ReturnType<typeof relayEnvelope>;
export type RelayFlow = {
  current(): Promise<RelayPin | undefined>;
  canWrite(): boolean;
  send(frame: Uint8Array): void | Promise<void>;
  close(): void;
};
type Pairing = {
  ready(): void;
  control(message: unknown): void;
  frame(frame: NonNullable<ReturnType<typeof readRelayEnvelope>>): boolean;
  close(): void;
};
export type RelayLinkStatus =
  { state: 'connecting' | 'connected' } | { state: 'offline' | 'retrying'; lastError: string };

type Options = {
  dial(): WebSocket;
  endpoint: Buffer;
  signingKey: KeyObject;
  staticSeed: Uint8Array;
  pin?(id: string): RelayPin | undefined | Promise<RelayPin | undefined>;
  attach?(id: string, session: Pick<Session, 'open' | 'seal'>, flow: RelayFlow): Phone;
  pairing?(send: (data: Outbound) => void): Pairing;
  onStatus?(status: RelayLinkStatus): void;
};

export function startRelayLink(options: Options) {
  const { endpoint, signingKey } = options;
  const peers = new Map<string, Peer>();
  let socket: WebSocket | undefined;
  let stopped = false;
  let sendNotice: ((peer: Buffer, body: Uint8Array) => void) | undefined;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout>;
  function reconnect(lastError: string) {
    if (stopped) return;
    options.onStatus?.({ state: 'retrying', lastError });
    const delay = Math.min(30_000, 500 * 2 ** attempt++);
    retry = setTimeout(dial, delay * (0.8 + Math.random() * 0.4));
  }
  function dial() {
    let connection: WebSocket;
    try {
      connection = options.dial();
    } catch {
      return reconnect('Could not open the Relay connection.');
    }
    socket = connection;
    connection.binaryType = 'arraybuffer';
    let lastError: string | undefined;
    const deadline = setTimeout(() => {
      lastError = 'The Relay handshake timed out.';
      connection.close();
    }, 10_000);
    const pending = new Map<string, symbol>();
    let challenged = false;
    let ready = false;
    const canWrite = () =>
      connection.readyState === WebSocket.OPEN && connection.bufferedAmount <= socketCap;
    function write(data: Outbound) {
      if (canWrite()) connection.send(data);
      else connection.close();
    }
    const pairing = options.pairing?.(write);
    const send = (peer: Buffer, kind: number, body: Uint8Array) =>
      write(relayEnvelope(endpoint, peer, kind, body));

    async function open(peer: Buffer, id: string, body: Buffer) {
      if (pending.has(id) || !options.attach) return;
      const opening = Symbol();
      pending.set(id, opening);
      let unattached: Session | undefined;
      try {
        const pin = await options.pin?.(id);
        if (stopped || socket !== connection || pending.get(id) !== opening) return;
        if (!pin) {
          pairing?.frame({ peer, kind: 1, body });
          return;
        }
        const current = async () => {
          const latest = await options.pin?.(id);
          return latest &&
            Buffer.from(pin.credential).equals(latest.credential) &&
            Buffer.from(pin.peer).equals(latest.peer)
            ? latest
            : undefined;
        };
        const { session, message2 } = await replySession(
          {
            pair: [pin.credential, endpoint, peer],
            peer: pin.peer,
            staticSeed: options.staticSeed,
          },
          body
        );
        unattached = session;
        if (stopped || socket !== connection || pending.get(id) !== opening) return;
        if (!(await current()) || !canWrite() || pending.get(id) !== opening) return;
        peers.get(id)?.close(false);
        const owner: Peer = {
          close(notify = true) {
            if (peers.get(id) !== owner) return;
            peers.delete(id);
            session.close();
            owner.phone.close();
            if (notify) send(peer, 3, Buffer.alloc(0));
          },
          phone: options.attach(id, session, {
            current,
            canWrite,
            send: (frame) => send(peer, 2, frame),
            close: () => owner.close(),
          }),
        };
        peers.set(id, owner);
        unattached = undefined;
        send(peer, 1, message2);
      } catch {
        if (socket !== connection || pending.get(id) !== opening) return;
        peers.get(id)?.close(false);
        send(peer, 3, Buffer.alloc(0));
      } finally {
        unattached?.close();
        if (pending.get(id) === opening) pending.delete(id);
      }
    }
    connection.onmessage = ({ data }) => {
      if (stopped || connection !== socket) return;
      let active: Peer | undefined;
      try {
        if (typeof data === 'string') {
          const message = JSON.parse(data);
          if (
            message.type === 'error' &&
            !ready &&
            ['revoked', 'authentication_failed', 'pair_not_allowed'].includes(message.code)
          ) {
            stopped = true;
            options.onStatus?.({
              state: 'offline',
              lastError:
                message.code === 'revoked'
                  ? 'The Relay endpoint was revoked.'
                  : 'Relay refused the connection.',
            });
            connection.close();
            return;
          }
          if (ready && !stopped) return pairing?.control(message);
          if (!challenged && message.type === 'challenge') {
            challenged = true;
            connection.send(challengeResponse(endpoint, signingKey, message.challenge));
          } else if (challenged && message.type === 'ready') {
            ready = true;
            attempt = 0;
            clearTimeout(deadline);
            options.onStatus?.({ state: 'connected' });
            sendNotice = (peer, body) => {
              if (canWrite()) connection.send(relayEnvelope(endpoint, peer, 4, body, 3600));
            };
            pairing?.ready();
          } else {
            connection.close();
          }
        } else if (ready && data instanceof ArrayBuffer) {
          const frame = readRelayEnvelope(Buffer.from(data), endpoint);
          if (!frame) return;
          if ((frame.kind !== 1 || !options.attach) && pairing?.frame(frame)) return;
          const id = frame.peer.toString('hex');
          active = peers.get(id);
          if (frame.kind === 1) void open(frame.peer, id, frame.body);
          if (frame.kind === 2) active?.phone.receive(frame.body);
          if (frame.kind === 3) {
            pending.delete(id);
            active?.close(false);
          }
        } else connection.close();
      } catch {
        if (active) active.close();
        else connection.close();
      }
    };
    connection.onclose = ({ code }) => {
      clearTimeout(deadline);
      sendNotice = undefined;
      pairing?.close();
      socket = undefined;
      for (const peer of peers.values()) peer.close(false);
      reconnect(
        lastError ?? (ready ? `Relay disconnected (code ${code}).` : 'Could not connect to Relay.')
      );
    };
  }
  options.onStatus?.({ state: 'connecting' });
  dial();
  return Object.assign(
    () => {
      stopped = true;
      sendNotice = undefined;
      clearTimeout(retry);
      socket?.close();
    },
    {
      closePeer: (id: string) => peers.get(id)?.close(),
      notify: (peer: Buffer, body: Uint8Array) => sendNotice?.(peer, body),
      isStopped: () => stopped,
    }
  );
}
