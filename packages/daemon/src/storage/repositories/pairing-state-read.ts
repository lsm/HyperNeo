import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { DevicePairingRepository } from './device-pairing-repository.ts';

class PairingStateReader {
  constructor(private readonly db: Database) {}

  listDevices() {
    return new DevicePairingRepository(this.db).listDevices();
  }

  listPending(now: number) {
    return new DevicePairingRepository(this.db).listPending(now);
  }

  listUnpaired() {
    return new DevicePairingRepository(this.db).listUnpaired();
  }

  listWouldRefuse() {
    return new DevicePairingRepository(this.db).listWouldRefuse();
  }

  isActiveDevice(id: string) {
    return new DevicePairingRepository(this.db).isActiveDevice(id);
  }
}

export const pairingStateReads = defineRepositoryOp(
  'pairing.state.read',
  'read',
  PairingStateReader,
  ['isActiveDevice', 'listDevices', 'listPending', 'listUnpaired', 'listWouldRefuse'] as const
);
