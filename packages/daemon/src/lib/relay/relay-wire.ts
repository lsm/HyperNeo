import { sign, type KeyObject } from 'node:crypto';

export function challengeResponse(endpoint: Buffer, key: KeyObject, challenge: unknown) {
  if (typeof challenge !== 'string' || !/^[0-9a-f]{64}$/.test(challenge))
    throw new Error('challenge');
  const data = Buffer.concat([
    Buffer.from('relay-v0/connect\0'),
    endpoint,
    Buffer.from(challenge, 'hex'),
  ]);
  return JSON.stringify({
    type: 'authenticate',
    endpoint_id: endpoint.toString('hex'),
    signature: sign(null, data, key).toString('hex'),
  });
}

export function readRelayEnvelope(bytes: Buffer, endpoint: Buffer) {
  if (
    bytes.length < 72 ||
    !bytes.subarray(0, 32).equals(endpoint) ||
    bytes.readUIntBE(65, 5) !== 0 ||
    bytes.readUInt16BE(70) !== bytes.length - 72
  )
    return;
  const kind = bytes[64];
  if (kind === 1 || kind === 2 || (kind === 3 && bytes.length === 72)) {
    return { peer: bytes.subarray(32, 64), kind, body: bytes.subarray(72) };
  }
}

export function relayEnvelope(
  endpoint: Buffer,
  peer: Buffer,
  kind: number,
  payload: Uint8Array,
  storeTtl = 0
) {
  const header = Buffer.alloc(72);
  header.set(peer, 0);
  header.set(endpoint, 32);
  header[64] = kind;
  if (storeTtl > 0) {
    header[65] = 1;
    header.writeUInt32BE(storeTtl, 66);
  }
  header.writeUInt16BE(payload.length, 70);
  return Buffer.concat([header, payload]);
}
