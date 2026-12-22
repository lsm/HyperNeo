import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { DevicePairingRepository } from './device-pairing-repository.ts';
import { PairingRequestRepository } from './pairing-request-repository.ts';

class PairingStateReader {
  constructor(private readonly db: Database) {}

  listDevices() {
    return new DevicePairingRepository(this.db).listDevices();
  }

  listPending(now: number, forManagement = false) {
    const pending = new DevicePairingRepository(this.db).listPending(now);
    if (!forManagement) return pending;
    const tickets = new PairingRequestRepository(this.db).listCancellableRequests(now);
    return [
      ...pending,
      ...tickets.map(({ id, name, expiresAt }) => ({
        id,
        kind: 'human' as const,
        name,
        requestedName: null,
        expiresAt,
        twoWay: false,
        phoneConfirmed: false,
        ticket: true as const,
      })),
    ];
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
