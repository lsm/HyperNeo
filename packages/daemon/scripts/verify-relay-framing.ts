import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { beginSession, replySession } from 'hyperneo-relay';
import {
  decideTunnelHeader,
  encodeTunnelMessage,
  TunnelReader,
} from '../src/lib/relay/tunnel-frames.ts';

function endpoint() {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return {
    seed: privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
    key: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32),
  };
}

const daemon = endpoint();
const phone = endpoint();
const pair = [randomBytes(32), randomBytes(32), randomBytes(32)] as const;
const opening = await beginSession({ pair, staticSeed: phone.seed, peer: daemon.key });
try {
  const answer = await replySession(
    { pair, staticSeed: daemon.seed, peer: phone.key },
    opening.message1
  );
  try {
    const sender = opening.finish(answer.message2);
    try {
      const auth = '"test-credential"';
      const hub = JSON.stringify({ method: 'system.health', padding: '🌱'.repeat(32_768) });
      const input = Buffer.concat([encodeTunnelMessage(2, auth), encodeTunnelMessage(3, hub)]);
      let authenticated = false;
      const messages: [number, string][] = [];
      const reader = new TunnelReader(
        (type, size) =>
          decideTunnelHeader(
            authenticated ? 'authenticated' : 'unauthenticated',
            'toDaemon',
            type,
            size
          ),
        () => true,
        async (type, body) => {
          await Promise.resolve();
          messages.push([type, body]);
          if (type === 2) authenticated = true;
        }
      );

      const frames = sender.seal(input);
      assert.ok(frames.length > 1);
      for (const frame of frames) await reader.read(answer.session.open(frame));
      assert.deepEqual(messages, [
        [2, auth],
        [3, hub],
      ]);
      assert.equal(reader.partial, false);
      process.stdout.write(
        `Decoded ${messages.length} tunnel messages in order from ${frames.length} Noise frames\n`
      );
    } finally {
      sender.close();
    }
  } finally {
    answer.session.close();
  }
} finally {
  opening.close();
}
