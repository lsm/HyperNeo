import { createDecipheriv, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createRelayReplySender } from '../../../../src/lib/relay/relay-notice.ts';
import type { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';

describe('createRelayReplySender', () => {
  it('seals where the reply is, so a tapped notification can open it', async () => {
    const daemon = generateKeyPairSync('x25519');
    const phone = generateKeyPairSync('x25519');
    const credential = '11'.repeat(32);
    const peerId = '22'.repeat(32);
    const endpoint = Buffer.alloc(32, 3);
    const peerKey = phone.publicKey
      .export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('hex');
    const sent: Buffer[] = [];
    const sendReply = createRelayReplySender(
      { run: async () => [{ credential, peerId, peerKey }] } as unknown as DbGateway,
      'relay',
      endpoint,
      daemon.privateKey,
      (_credential, sealed) => {
        sent.push(sealed);
        return undefined;
      }
    );

    await sendReply({ conversationId: 'conversation', publicationId: 'reply', fullText: 'Done.' });

    expect(sent).toHaveLength(1);
    const pair = Buffer.concat([
      Buffer.from(credential, 'hex'),
      endpoint,
      Buffer.from(peerId, 'hex'),
    ]);
    const shared = diffieHellman({ privateKey: phone.privateKey, publicKey: daemon.publicKey });
    const key = Buffer.from(
      hkdfSync('sha256', shared, pair, Buffer.from('hyperneo/relay-v0/notification\0'), 32)
    );
    const decipher = createDecipheriv('aes-256-gcm', key, sent[0].subarray(0, 12));
    decipher.setAAD(pair);
    decipher.setAuthTag(sent[0].subarray(-16));
    const clear = Buffer.concat([decipher.update(sent[0].subarray(12, -16)), decipher.final()]);
    expect(JSON.parse(clear.toString())).toEqual({
      kind: 'neo.reply',
      conversationId: 'conversation',
      publicationId: 'reply',
      text: 'Done.',
    });
  });
});
