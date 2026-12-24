import { setTimeout as delay } from 'node:timers/promises';
import type { RelayCoreClient } from 'hyperneo-relay';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import {
  acknowledgeRelayRevocation,
  readRelayRevocations,
  retireEndedRelayPairs,
} from '../../storage/repositories/relay-qr-repository.ts';
import { Logger } from '../logger.ts';
import { relayRefusal } from './relay-endpoint.ts';

const log = new Logger('relay-revocations');
const RETRY_MS = 5_000;
export const DENIED_PAIR_GRACE_MS = 60_000;
type Core = Pick<RelayCoreClient, 'revoke' | 'resumePairReports'>;
type Options = {
  db: DbGateway;
  host: string;
  core: Core;
  signal: AbortSignal;
  closePeer(peerId: string): void;
};

async function requestRevocation(core: Core, peerId: string, signal: AbortSignal) {
  const { status, body } = await core.revoke(Buffer.from(peerId, 'hex'))(signal);
  if (status === 200) return 'revoked';
  return ['pair_not_allowed', 'revoked'].includes(relayRefusal(body) ?? '') ? 'refused' : 'retry';
}

const revokePeer = (superpipe({})('relay.peer.revoke') as PipelineAPI)
  .input(['core', 'peerId', 'signal'])
  .pipe(requestRevocation, ['core', 'peerId', 'signal'], 'outcome')
  .pipe(
    async (outcome: string, core: Core, peerId: string, signal: AbortSignal) => {
      if (outcome !== 'refused') return outcome;
      await core.resumePairReports(signal);
      return requestRevocation(core, peerId, signal);
    },
    ['outcome', 'core', 'peerId', 'signal'],
    'outcome'
  )
  .pipe((outcome: string) => outcome !== 'retry', 'outcome', 'settled')
  .endAsync('settled') as (core: Core, peerId: string, signal: AbortSignal) => Promise<boolean>;

export function createRelayRevoker({ db, host, core, signal, closePeer }: Options) {
  const revoking = new Set<string>();

  async function revoke(peerId: string) {
    while (!(await revokePeer(core, peerId, signal).catch(() => false)))
      await delay(RETRY_MS, undefined, { signal });
    await db.run(acknowledgeRelayRevocation, { host, peerId });
  }

  return async function revokePeers(): Promise<void> {
    try {
      await db.run(retireEndedRelayPairs, {
        host,
        deniedBefore: Date.now() - DENIED_PAIR_GRACE_MS,
      });
      for (const { peerId } of await db.run(readRelayRevocations, host)) {
        closePeer(peerId);
        if (revoking.has(peerId)) continue;
        revoking.add(peerId);
        void revoke(peerId)
          .catch((error: unknown) => {
            if (!signal.aborted) log.warn('Could not finish a Relay revocation', error);
          })
          .finally(() => revoking.delete(peerId));
      }
    } catch (error) {
      if (signal.aborted) return;
      log.warn('Could not read Relay revocations', error);
      await delay(RETRY_MS, undefined, { signal }).then(revokePeers, () => {});
    }
  };
}
