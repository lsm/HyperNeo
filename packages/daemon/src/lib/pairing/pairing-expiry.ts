import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { revokeExpiredPairingGrants } from '../../storage/repositories/pairing-revoke-write.ts';
import { Logger } from '../logger.ts';
import { announceDeviceRevoked } from './upgrade-auth.ts';

const SWEEP_INTERVAL_MS = 60_000;
const log = new Logger('pairing-expiry');

export async function startPairingExpiry(db: DbGateway) {
  const sweep = async () => {
    try {
      const devices = await db.run(revokeExpiredPairingGrants, Date.now());
      for (const { id } of devices) announceDeviceRevoked(id);
    } catch (error) {
      log.warn('Could not revoke expired pairing grants:', error);
    }
  };
  await sweep();
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    running ??= sweep().finally(() => {
      running = undefined;
    });
  }, SWEEP_INTERVAL_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
