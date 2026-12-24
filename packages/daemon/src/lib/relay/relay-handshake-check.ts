import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { type RelayRoutes, RelaySession } from 'hyperneo-relay';

const DEADLINE_MS = 20_000;
type Pair = Parameters<RelayRoutes['addPair']>[0];

function x25519() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    seed: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32),
    key: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32),
  };
}

function loopbackRoutes(peer: () => Pair | undefined) {
  const nodeId = Buffer.alloc(32, 1);
  let pair: Pair | undefined;
  const send = (envelope: Uint8Array) =>
    queueMicrotask(() => peer()?.receive?.(nodeId, envelope[64], envelope.subarray(72)));
  const routes = {
    nodeListSequence: 0n,
    addPair: (added: Pair) => {
      pair = added;
    },
    routes: () => [{ nodeId, twoWay: true, send }],
    forgetEvidence() {},
    receiveCertificate() {},
    seekList() {},
    acknowledged() {},
  } as unknown as RelayRoutes;
  return { routes, pair: () => pair };
}

export async function runRelayHandshakeCheck(): Promise<void> {
  const record = randomBytes(224);
  const pairSecret = randomBytes(32);
  const inviter = x25519();
  const phone = x25519();
  const delivered = Promise.withResolvers<void>();
  const inviterRoutes = loopbackRoutes(() => phoneRoutes.pair());
  const phoneRoutes = loopbackRoutes(() => inviterRoutes.pair());
  const deadline = setTimeout(
    () => delivered.reject(new Error('The Relay handshake did not complete')),
    DEADLINE_MS
  );
  const answering = new RelaySession(inviterRoutes.routes, {
    record,
    pairSecret,
    peerCertificate: record.subarray(64, 96),
    peer: phone.key,
    staticSeed: inviter.seed,
    savePeerCertificate() {},
    onData: () => delivered.resolve(),
  });
  const starting = new RelaySession(phoneRoutes.routes, {
    record,
    pairSecret,
    peerCertificate: record.subarray(32, 64),
    peer: inviter.key,
    staticSeed: phone.seed,
    savePeerCertificate() {},
    onData() {},
  });
  try {
    starting.send(Buffer.from('check')).catch(() => {});
    await delivered.promise;
  } finally {
    clearTimeout(deadline);
    starting.close();
    answering.close();
  }
}
