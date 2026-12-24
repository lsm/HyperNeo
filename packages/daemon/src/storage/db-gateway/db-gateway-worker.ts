import { publishSQLiteWorkerLogs } from '../sqlite-worker-observability.ts';
import { Database } from '../sqlite-compat.ts';
import { ChangeRecorder, type DbOp } from './db-op.ts';
import { DB_OPS } from './db-ops.ts';
import { loadSpaceDbOps } from '../../lib/space-module-loader.ts';
import { isSpaceEnabled, registerSchemaExtension } from '../schema/extensions.ts';
import { SPACE_SCHEMA } from '../schema/space-schema.ts';
import type { DbGatewayReply, DbGatewayRequest } from './db-gateway.ts';

const spaceEnabled = isSpaceEnabled();
if (spaceEnabled) registerSchemaExtension(SPACE_SCHEMA);

const worker = globalThis as unknown as {
  onmessage: (event: { data: DbGatewayRequest }) => void;
  postMessage(reply: DbGatewayReply): void;
};
let spaceOps: ReadonlyMap<string, DbOp<never, unknown>> | null = null;
let db: Database | null = null;
let identity: Record<string, unknown> = {};
publishSQLiteWorkerLogs(
  (message) => worker.postMessage(message),
  () => identity
);

worker.onmessage = ({ data }) => {
  const { id, lane, op: name } = data;
  const mode = lane === 'write' ? 'write' : 'read';
  identity = { workerOperation: name, workerRequestId: id };
  if (name === null) {
    db?.close();
    db = null;
    worker.postMessage({ id, result: null });
    return;
  }

  try {
    const op = DB_OPS.get(name) ?? spaceOps?.get(name);
    if (!op || op.mode !== mode) throw new Error(`Unknown ${lane} DB op: ${name}`);
    if (!db) {
      db = new Database(
        data.dbPath,
        mode === 'read'
          ? { readonly: true, queryObservability: data.queryObservability }
          : { queryObservability: data.queryObservability }
      );
      db.exec(
        mode === 'read'
          ? 'PRAGMA query_only=ON; PRAGMA busy_timeout=5000'
          : 'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL'
      );
    }
    const open = db;
    const recorder = new ChangeRecorder();
    const result = open.transaction(
      () => op.run(open, data.args as never, recorder),
      mode === 'write' ? 'immediate' : 'deferred'
    )();
    worker.postMessage({ id, result, changes: recorder.changes });
  } catch (error) {
    worker.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};

if (spaceEnabled) spaceOps = await loadSpaceDbOps();
worker.postMessage({ ready: true });
