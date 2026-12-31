import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
export function isPairedDeviceActive(db: Database, id: string): boolean {
  return !!db.prepare('SELECT 1 FROM paired_devices WHERE id = ? AND revoked_at IS NULL').get(id);
}

class ConnectedDeviceReader {
  constructor(private readonly db: Database) {}

  inactive(ids: readonly string[]) {
    return ids.filter((id) => !isPairedDeviceActive(this.db, id));
  }
}

export const connectedDeviceReads = defineRepositoryOp(
  'pairing.connectedDevices.read',
  'read',
  ConnectedDeviceReader,
  ['inactive'] as const
);
