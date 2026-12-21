import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { readRelayNoticeRecipients } from '../../storage/repositories/relay-qr-repository.ts';
import { Logger } from '../logger.ts';

const log = new Logger('relay-notice');
const x25519PublicPrefix = Buffer.from('302a300506032b656e032100', 'hex');
const keyInfo = Buffer.from('hyperneo/relay-v0/notification\0');

export function createRelayReplySender(
  db: DbGateway,
  host: string,
  endpoint: Buffer,
  privateKey: KeyObject,
  send: (peer: Buffer, body: Buffer) => void
) {
  const run = (superpipe({})('relay.notification.reply') as PipelineAPI)
    .input('conversationId')
    .pipe(() => db.run(readRelayNoticeRecipients, host), 'conversationId', 'recipients')
    .pipe(
      (conversationId: string, recipients: ReturnType<typeof readRelayNoticeRecipients.run>) => {
        const notice = Buffer.from(JSON.stringify({ kind: 'neo.reply', conversationId }));
        for (const { credential, peerId, peerKey } of recipients) {
          const peer = Buffer.from(peerId, 'hex');
          const pair = Buffer.concat([Buffer.from(credential, 'hex'), endpoint, peer]);
          const publicKey = createPublicKey({
            key: Buffer.concat([x25519PublicPrefix, Buffer.from(peerKey, 'hex')]),
            type: 'spki',
            format: 'der',
          });
          const shared = diffieHellman({ privateKey, publicKey });
          const key = Buffer.from(hkdfSync('sha256', shared, pair, keyInfo, 32));
          const nonce = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', key, nonce);
          cipher.setAAD(pair);
          send(
            peer,
            Buffer.concat([nonce, cipher.update(notice), cipher.final(), cipher.getAuthTag()])
          );
        }
      },
      ['conversationId', 'recipients'],
      'sent'
    )
    .endAsync('sent') as (conversationId: string) => Promise<void>;

  return (conversationId: string) =>
    run(conversationId).catch((error: unknown) =>
      log.warn('Could not deliver relay notification', error)
    );
}
