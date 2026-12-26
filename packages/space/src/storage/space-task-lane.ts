import { boundGatewayFor, DbGateway } from '../../../daemon/src/storage/db-gateway/db-gateway.ts';
import type { ReactiveDatabase } from '../../../daemon/src/storage/reactive-database.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';

export function spaceTaskLaneFor(
  db: Database,
  changes?: Pick<ReactiveDatabase, 'notifyChange'>
): DbGateway {
  const bound = boundGatewayFor(db);
  if (bound) return bound;
  const lane = new DbGateway(':memory:', db);
  lane.onChanges = (recorded) => {
    for (const { table, scope } of recorded) changes?.notifyChange(table, scope);
  };
  return lane;
}
