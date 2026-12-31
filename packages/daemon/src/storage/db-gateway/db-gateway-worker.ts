import { publishSQLiteWorkerLogs } from '../sqlite-worker-observability.ts';
import { Database } from '../sqlite-compat.ts';
import { ChangeRecorder } from './db-op.ts';
import { DB_OPS } from './db-ops.ts';
import { loadExtensionSchemas } from '../../lib/space-module-loader.ts';
import { extensionDbOperation, registerSchemaExtension } from '../schema/extensions.ts';
import type { DbGatewayReply, DbGatewayRequest } from './db-gateway.ts';

const worker = globalThis as unknown as {
  onmessage: (event: { data: DbGatewayRequest }) => void;
  postMessage(reply: DbGatewayReply): void;
};
let db: Database | null = null;
let identity: Record<string, unknown> = {};
publishSQLiteWorkerLogs(
  (message) => worker.postMessage(message),
  () => identity
);

async function runRequest(data: DbGatewayRequest): Promise<void> {
  const { id, lane, op: name } = data;
  const mode = lane === 'write' ? 'write' : 'read';
  identity = { workerOperation: name, workerRequestId: id };
  try {
    if (name === null) {
      db?.close();
      db = null;
      worker.postMessage({ id, result: null });
      return;
    }
    const op = (await DB_OPS.get(name)?.()) ?? extensionDbOperation(name);
    if (!op || op.name !== name || op.mode !== mode)
      throw new Error(`Unknown ${lane} DB op: ${name}`);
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
}

let queue = Promise.resolve();
worker.onmessage = ({ data }) => {
  queue = queue.then(() => runRequest(data));
};

for (const schema of await loadExtensionSchemas()) registerSchemaExtension(schema);
worker.postMessage({ ready: true });
