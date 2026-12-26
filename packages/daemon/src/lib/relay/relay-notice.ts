import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { markdownPlainText } from '@hyperneo/shared/types/markdown-plain-text';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { readRelayNoticeRecipients } from '../../storage/repositories/relay-qr-repository.ts';
import { Logger } from '../logger.ts';
import { relayRefusal } from './relay-endpoint.ts';

const log = new Logger('relay-notice');
const x25519PublicPrefix = Buffer.from('302a300506032b656e032100', 'hex');
type Delivery = { status: number; body: Buffer };
const keyInfo = Buffer.from('hyperneo/relay-v0/notification\0');
const noticeTextLimit = 200;
type Reply = Pick<NeoPublication, 'conversationId' | 'publicationId' | 'shortText' | 'fullText'>;

export function createRelayReplySender(
  db: DbGateway,
  host: string,
  endpoint: Buffer,
  privateKey: KeyObject,
  send: (credential: string, sealed: Buffer) => Promise<Delivery | undefined> | undefined
) {
  const run = (superpipe({})('relay.notification.reply') as PipelineAPI)
    .input('reply')
    .pipe(() => db.run(readRelayNoticeRecipients, host), 'reply', 'recipients')
    .pipe(
      async (
        { conversationId, publicationId, shortText, fullText }: Reply,
        recipients: ReturnType<typeof readRelayNoticeRecipients.run>
      ) => {
        const text = [...markdownPlainText(shortText ?? fullText)]
          .slice(0, noticeTextLimit)
          .join('');
        const notice = Buffer.from(
          JSON.stringify({ kind: 'neo.reply', conversationId, publicationId, text })
        );
        const deliveries = recipients.map(async ({ credential, peerId, peerKey }) => {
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
          const reply = await send(
            credential,
            Buffer.concat([nonce, cipher.update(notice), cipher.final(), cipher.getAuthTag()])
          );
          if (reply && reply.status !== 200)
            throw new Error(`Relay refused the notification (${relayRefusal(reply.body)})`);
        });
        for (const delivery of await Promise.allSettled(deliveries))
          if (delivery.status === 'rejected')
            log.warn('Could not deliver relay notification', delivery.reason);
      },
      ['reply', 'recipients'],
      'sent'
    )
    .endAsync('sent') as (reply: Reply) => Promise<void>;

  return (reply: Reply) =>
    run(reply).catch((error: unknown) =>
      log.warn('Could not read relay notification recipients', error)
    );
}
