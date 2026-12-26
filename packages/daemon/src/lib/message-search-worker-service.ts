import { runtimeWorkerUrl } from './runtime-worker-url.ts';
import { extensionWorkerEnv } from './space-module-loader.ts';
import { generateUUID } from '@hyperneo/shared';
import type { MessageSearchParams, MessageSearchResponse } from '../storage/message-search.ts';

const DEFAULT_MESSAGE_SEARCH_TIMEOUT_MS = 2_000;

type ActiveSearch = {
  worker: Worker;
  timer: ReturnType<typeof setTimeout>;
  params: MessageSearchParams;
  resolve: (response: MessageSearchResponse) => void;
};

type WorkerMessage = { id: string; result: MessageSearchResponse } | { id: string; error: string };

function emptySearchResponse(params: MessageSearchParams): MessageSearchResponse {
  return {
    results: [],
    limit: Math.min(Math.max(params.limit ?? 25, 1), 50),
    offset: Math.max(params.offset ?? 0, 0),
  };
}

export class MessageSearchWorkerService {
  private activeByKey = new Map<string, ActiveSearch>();

  constructor(
    private dbPath: string,
    private timeoutMs = DEFAULT_MESSAGE_SEARCH_TIMEOUT_MS
  ) {}

  search(params: MessageSearchParams, coalesceKey: string): Promise<MessageSearchResponse> {
    this.cancel(coalesceKey);

    const requestId = generateUUID();
    const worker = new Worker(
      runtimeWorkerUrl(
        './message-search-worker.ts',
        './daemon/src/lib/message-search-worker.ts',
        import.meta.url
      ).toString(),
      {
        type: 'module',
        env: { ...process.env, ...extensionWorkerEnv() },
      } as WorkerOptions
    );

    return new Promise<MessageSearchResponse>((resolve) => {
      const cleanup = () => {
        const active = this.activeByKey.get(coalesceKey);
        if (active?.worker === worker) {
          this.activeByKey.delete(coalesceKey);
        }
        clearTimeout(timer);
        worker.terminate();
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve(emptySearchResponse(params));
      }, this.timeoutMs);

      this.activeByKey.set(coalesceKey, { worker, timer, params, resolve });

      worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
        const message = event.data;
        if (message.id !== requestId) return;
        cleanup();
        resolve('result' in message ? message.result : emptySearchResponse(params));
      };

      worker.onerror = () => {
        cleanup();
        resolve(emptySearchResponse(params));
      };

      worker.postMessage({ id: requestId, dbPath: this.dbPath, params });
    });
  }

  private cancel(coalesceKey: string): void {
    const active = this.activeByKey.get(coalesceKey);
    if (!active) return;
    clearTimeout(active.timer);
    active.worker.terminate();
    this.activeByKey.delete(coalesceKey);
    active.resolve(emptySearchResponse(active.params));
  }
}
