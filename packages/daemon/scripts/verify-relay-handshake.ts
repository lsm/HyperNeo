import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { beginSession } from 'hyperneo-relay';
import { startRelayLink } from '../src/lib/relay/relay-link.ts';
import { relayEnvelope } from '../src/lib/relay/relay-wire.ts';
import { createRelayProofFixture } from './relay-proof-fixture.ts';

const [nodeEntrypoint, directory] = process.argv.slice(2);
const fixture = await createRelayProofFixture(nodeEntrypoint, resolve(directory));
const { e, p, ws, credential, tuple, signal, phone, receive } = fixture;
const connected = Promise.withResolvers<WebSocket>();
const reconnected = Promise.withResolvers<WebSocket>();
let first: WebSocket | undefined;
let closed = 0;
let failAttach = false;
const stop = startRelayLink({
  dial() {
    const socket = new WebSocket(ws);
    socket.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || JSON.parse(data).type !== 'ready') return;
      if (first) reconnected.resolve(socket);
      else connected.resolve(socket);
      first ??= socket;
    });
    return socket;
  },
  endpoint: e.id,
  signingKey: e.key,
  staticSeed: e.seed,
  pin: (id) => (id === p.id.toString('hex') ? { credential, peer: p.peer } : undefined),
  attach(_, session, flow) {
    if (failAttach) throw new Error('test attachment failure');
    return {
      receive(frame) {
        for (const response of session.seal(session.open(frame))) flow.send(response);
      },
      close() {
        closed += 1;
      },
    };
  },
});

async function echo(text: string, congest?: WebSocket, corrupt = false) {
  const opening = await beginSession({ pair: tuple, staticSeed: p.seed, peer: e.peer });
  try {
    phone.send(relayEnvelope(p.id, e.id, 1, opening.message1));
    const session = opening.finish(await receive(1));
    try {
      for (const frame of session.seal(Buffer.from(text)))
        phone.send(relayEnvelope(p.id, e.id, 2, frame));
      assert.equal(session.open(await receive(2)).toString(), text);
      if (corrupt) {
        phone.send(relayEnvelope(p.id, e.id, 2, Buffer.alloc(32)));
        await receive(3);
      }
      if (congest) {
        Object.defineProperty(congest, 'bufferedAmount', { value: 4 * 1024 * 1024 + 1 });
        for (const frame of session.seal(Buffer.from('while the relay is congested')))
          phone.send(relayEnvelope(p.id, e.id, 2, frame));
      }
    } finally {
      session.close();
    }
  } finally {
    opening.close();
  }
}

const timedOut = once(signal, 'abort').then(() => {
  throw signal.reason;
});
try {
  const socket = await Promise.race([connected.promise, timedOut]);
  failAttach = true;
  const opening = await beginSession({ pair: tuple, staticSeed: p.seed, peer: e.peer });
  try {
    phone.send(relayEnvelope(p.id, e.id, 1, opening.message1));
    await receive(3);
  } finally {
    opening.close();
  }
  failAttach = false;
  await echo('before a corrupt frame', undefined, true);
  assert.equal(socket.readyState, WebSocket.OPEN);
  assert.equal(closed, 1);
  process.stdout.write('Isolated attachment and payload failures to the peer session\n');
  await echo('first connection', socket);
  await Promise.race([reconnected.promise, timedOut]);
  assert.equal(closed, 2);
  await echo('after daemon reconnect');
  process.stdout.write(
    'Echoed two messages through the relay before and after backpressure closed the daemon link\n'
  );
} finally {
  stop();
  await fixture.stop();
}
