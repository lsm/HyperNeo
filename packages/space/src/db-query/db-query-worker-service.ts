import { runtimeWorkerUrl } from '../../../daemon/src/lib/runtime-worker-url.ts';
import { generateUUID } from '@hyperneo/shared';
import type { DbScopeType } from '../../../daemon/src/lib/db-query/scope-config.ts';
import {
  ScopedCopyBudgetExceededError,
  type ScopedDbQuery,
  type ScopedDbQueryResult,
} from '../../../daemon/src/lib/db-query/scoped-query.ts';

const DEFAULT_DB_QUERY_TIMEOUT_MS = 10_000;

export type DbQueryRequest = ScopedDbQuery & {
  scopeType: DbScopeType;
  scopeValue: string;
};

type ActiveDbQuery = {
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (result: ScopedDbQueryResult) => void;
  reject: (error: Error) => void;
};

type DbQueryWorkerMessage =
  | { id: string; started: true }
  | { id: string; result: ScopedDbQueryResult }
  | {
      id: string;
      error: string | { code?: string; message: string };
    };

function workerError(error: string | { code?: string; message: string }): Error {
  if (typeof error === 'string') return new Error(error);
  return error.code === 'scoped_copy_budget_exceeded'
    ? new ScopedCopyBudgetExceededError(error.message)
    : new Error(error.message);
}

function createDbQueryWorker(): Worker {
  return new Worker(
    runtimeWorkerUrl(
      '../../../daemon/src/lib/db-query/db-query-worker.ts',
      './daemon/src/lib/db-query/db-query-worker.ts',
      import.meta.url
    ).toString(),
    {
      type: 'module',
    }
  );
}

export class DbQueryWorkerUnavailableError extends Error {
  constructor(reason?: string) {
    super(reason ? `db_query worker unavailable: ${reason}` : 'db_query worker unavailable');
  }
}

export class DbQueryWorkerService {
  private worker: Worker | null = null;
  private activeById = new Map<string, ActiveDbQuery>();
  private closed = false;

  constructor(
    private dbPath: string,
    private timeoutMs: number = DEFAULT_DB_QUERY_TIMEOUT_MS,
    private spawnWorker: () => Worker = createDbQueryWorker
  ) {}

  query(request: DbQueryRequest): Promise<ScopedDbQueryResult> {
    if (this.closed) {
      return Promise.reject(new Error('Query cancelled'));
    }
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (error) {
      return Promise.reject(
        new DbQueryWorkerUnavailableError(error instanceof Error ? error.message : String(error))
      );
    }
    const id = generateUUID();
    return new Promise<ScopedDbQueryResult>((resolve, reject) => {
      this.activeById.set(id, { timer: null, resolve, reject });
      try {
        worker.postMessage({
          id,
          dbPath: this.dbPath,
          scopeType: request.scopeType,
          scopeValue: request.scopeValue,
          sql: request.sql,
          params: request.params,
          limit: request.limit,
        });
      } catch (error) {
        this.activeById.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    this.closed = true;
    this.failAll(new Error('Query cancelled'));
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.spawnWorker();
    worker.onmessage = (event: MessageEvent<DbQueryWorkerMessage>) => {
      const message = event.data;
      const active = this.activeById.get(message.id);
      if (!active) return;
      if ('started' in message) {
        if (active.timer === null) {
          active.timer = setTimeout(() => {
            this.failAll(new Error('Query timed out'));
          }, this.timeoutMs);
        }
        return;
      }
      this.activeById.delete(message.id);
      if (active.timer !== null) {
        clearTimeout(active.timer);
      }
      if ('result' in message) {
        active.resolve(message.result);
      } else {
        active.reject(workerError(message.error));
      }
    };
    worker.onerror = () => {
      this.failAll(new DbQueryWorkerUnavailableError(), new Error('Query timed out'));
    };
    this.worker = worker;
    return worker;
  }

  private failAll(unstartedError: Error, startedError: Error = unstartedError): void {
    this.worker?.terminate();
    this.worker = null;
    const activeRequests = [...this.activeById.values()];
    this.activeById.clear();
    for (const active of activeRequests) {
      if (active.timer !== null) {
        clearTimeout(active.timer);
        active.reject(startedError);
      } else {
        active.reject(unstartedError);
      }
    }
  }
}
