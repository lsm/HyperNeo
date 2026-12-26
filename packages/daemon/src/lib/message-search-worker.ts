import { Database as BunDatabase } from '../storage/sqlite-compat.ts';
import type { MessageSearchParams, MessageSearchResponse } from '../storage/message-search.ts';
import { registerSchemaExtension } from '../storage/schema/extensions.ts';
import { SDKMessageRepository } from '../storage/repositories/sdk-message-repository.ts';
import { loadExtensionSchemas } from './space-module-loader.ts';

type SearchWorkerRequest = {
  id: string;
  dbPath: string;
  params: MessageSearchParams;
};

type SearchWorkerResponse =
  { id: string; result: MessageSearchResponse } | { id: string; error: string };

type WorkerGlobal = {
  onmessage: ((event: { data: SearchWorkerRequest }) => void | Promise<void>) | null;
  postMessage(message: SearchWorkerResponse): void;
};

const worker = globalThis as unknown as WorkerGlobal;
const extensionsReady = loadExtensionSchemas().then((schemas) =>
  schemas.forEach(registerSchemaExtension)
);

worker.onmessage = async (event) => {
  const { id, dbPath, params } = event.data;
  let db: BunDatabase | null = null;
  try {
    await extensionsReady;
    db = new BunDatabase(dbPath, { readonly: true });
    db.exec(`PRAGMA query_only = ON`);
    db.exec(`PRAGMA busy_timeout = 1000`);
    const repository = new SDKMessageRepository(db);
    worker.postMessage({ id, result: repository.searchMessages(params) });
  } catch (error) {
    worker.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    db?.close();
  }
};
