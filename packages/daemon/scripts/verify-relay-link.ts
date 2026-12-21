import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { beginSession } from 'hyperneo-relay';
import { createDaemonApp } from '../src/app.ts';
import { getConfig } from '../src/config.ts';
import { startRelayTunnel } from '../src/lib/relay/relay-phone.ts';
import { relayEnvelope } from '../src/lib/relay/relay-wire.ts';
import {
  decideTunnelHeader,
  encodeTunnelMessage,
  TunnelReader,
} from '../src/lib/relay/tunnel-frames.ts';
import { createWebSocketHandlers } from '../src/routes/setup-websocket.ts';
import { createRelayProofFixture } from './relay-proof-fixture.ts';

const [nodeEntrypoint, directory] = process.argv.slice(2);
const run = resolve(directory);
const fixture = await createRelayProofFixture(nodeEntrypoint, run);
const { e, p, ws, tuple, credential, phone, receive, signal } = fixture;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let stop: (() => void) | undefined;
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
      disableWorktrees: true,
    },
    standalone: true,
    verbose: false,
  });
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  const pin = { peer: p.peer, credential, host: 'relay', target: null, deviceId: null };
  const deviceCredential = randomBytes(32).toString('hex');
  const daemonReady = Promise.withResolvers<void>();
  stop = startRelayTunnel({
    dial: () => {
      const socket = new WebSocket(ws);
      socket.addEventListener('message', (event) => {
        if (typeof event.data === 'string' && JSON.parse(event.data).type === 'ready')
          daemonReady.resolve();
      });
      return socket;
    },
    endpoint: e.id,
    signingKey: e.key,
    staticSeed: e.seed,
    pin: (id) => (id === p.id.toString('hex') ? pin : undefined),
    authenticate: async (token) =>
      token === deviceCredential
        ? { value: { connectionSessionId: randomBytes(16).toString('hex') } }
        : { reason: 'refused' },
    handlers: createWebSocketHandlers(app.transport, app.sessionManager),
    http: async () => undefined,
  });
  await Promise.race([
    daemonReady.promise,
    once(signal, 'abort').then(() => {
      throw signal.reason;
    }),
  ]);
  const denied = await beginSession({ pair: tuple, staticSeed: p.seed, peer: e.peer });
  try {
    phone.send(relayEnvelope(p.id, e.id, 1, denied.message1));
    const sdk = denied.finish(await receive(1));
    try {
      const input = Buffer.concat([
        encodeTunnelMessage(2, JSON.stringify('invalid-device-credential')),
        encodeTunnelMessage(3, '{}'),
      ]);
      for (const frame of sdk.seal(input)) phone.send(relayEnvelope(p.id, e.id, 2, frame));
      const refused = sdk.open(await receive(2));
      assert.deepEqual(refused, encodeTunnelMessage(2, '{"refused":true}'));
      assert.equal((await receive(3)).length, 0);
      process.stdout.write('Refused invalid credentials before opening the hub socket\n');
    } finally {
      sdk.close();
    }
  } finally {
    denied.close();
  }
  const opening = await beginSession({ pair: tuple, staticSeed: p.seed, peer: e.peer });
  try {
    phone.send(relayEnvelope(p.id, e.id, 1, opening.message1));
    const sdk = opening.finish(await receive(1));
    try {
      const id = crypto.randomUUID();
      const auth = encodeTunnelMessage(2, JSON.stringify(deviceCredential));
      const hub = encodeTunnelMessage(
        3,
        JSON.stringify({
          id,
          type: 'REQ',
          method: 'system.health',
          sessionId: 'global',
          timestamp: new Date().toISOString(),
        })
      );
      for (const frame of sdk.seal(Buffer.concat([auth, hub])))
        phone.send(relayEnvelope(p.id, e.id, 2, frame));
      let authenticated = false;
      let health = false;
      const reader = new TunnelReader(
        (type, size) =>
          decideTunnelHeader(
            authenticated ? 'authenticated' : 'unauthenticated',
            'toPhone',
            type,
            size
          ),
        () => true,
        (type, body) => {
          const reply = JSON.parse(body);
          if (type === 2) {
            assert.deepEqual(reply, { ok: true });
            authenticated = true;
          } else if (reply.requestId === id) {
            assert.equal(reply.data?.status, 'ok');
            health = true;
          }
        }
      );
      while (!health) await reader.read(sdk.open(await receive(2)));
      process.stdout.write('system.health status=ok over the local relay after auth\n');
    } finally {
      sdk.close();
    }
  } finally {
    opening.close();
  }
} finally {
  stop?.();
  try {
    await app?.cleanup();
  } finally {
    await fixture.stop();
  }
  process.stdout.write('Stopped the test daemon and relay node\n');
}
