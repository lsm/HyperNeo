import superpipe, { type PipelineAPI } from 'superpipe';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { runtimeWorkerUrl } from '../runtime-worker-url.ts';
import { buildSafeProcessEnv } from '../safe-process-env.ts';
import type { listInCopilotThread } from './copilot-discovery.ts';
import {
  CopilotEffortUnavailableError,
  CopilotModelUnavailableError,
  CopilotPermissionModeError,
  type CopilotWorkerConfig,
  type openCopilotWorker,
} from './copilot-worker.ts';

function replaceFile(file: string, json: string) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, json, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

export const write = (superpipe({})('copilot-save-record') as PipelineAPI)
  .input(['file', 'value'])
  .pipe((value: unknown) => JSON.stringify(value), 'value', 'json')
  .pipe(replaceFile, ['file', 'json'], 'saved')
  .end('saved') as (file: string, value: unknown) => void;

export const inputPathFor = (directory: string, id: string, input: string) =>
  join(directory, 'receipts', id, `${encodeURIComponent(input)}.json`);

type Session = Awaited<ReturnType<typeof openCopilotWorker>>;
type Config = Omit<CopilotWorkerConfig, 'onInput' | 'onStatus'> & { directory: string };
type Actions = Omit<Session, 'terminal' | 'peekStatus'> & {
  open: (config: Config) => Promise<void>;
  list: typeof listInCopilotThread;
};
export type Request = {
  [K in keyof Actions]: { id: number; method: K; args: Parameters<Actions[K]> };
}[keyof Actions];
export const failures = [
  CopilotModelUnavailableError,
  CopilotEffortUnavailableError,
  CopilotPermissionModeError,
];

function connect(onStatus?: CopilotWorkerConfig['onStatus']) {
  const worker = new Worker(
    runtimeWorkerUrl(
      './copilot-sdk-worker.ts',
      './daemon/src/lib/drivers/copilot-sdk-worker.ts',
      import.meta.url
    )
  );
  const terminal = Promise.withResolvers<void>();
  const pending = new Map<number, PromiseWithResolvers<unknown>>();
  let next = 0;
  let status: ReturnType<Session['peekStatus']> = 'queued';
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    status = 'unreachable';
    void worker.terminate();
    for (const call of pending.values()) call.reject(new Error('Copilot worker disconnected'));
    pending.clear();
    terminal.resolve();
  };
  worker.on('error', stop);
  worker.on('exit', stop);
  worker.on('message', (data) => {
    if (data.status) status = data.status;
    if (data.changed) return onStatus?.(status);
    if (data.terminal) return terminal.resolve();
    const call = pending.get(data.id);
    if (data.error !== undefined) {
      const Failure = failures[data.kind] ?? Error;
      call?.reject(new Failure(data.error));
    } else call?.resolve(data.result);
  });
  async function call<K extends keyof Actions>(
    method: K,
    ...args: Parameters<Actions[K]>
  ): Promise<Awaited<ReturnType<Actions[K]>>> {
    if (stopped) throw new Error('Copilot worker disconnected');
    const id = ++next;
    const request = Promise.withResolvers<unknown>();
    pending.set(id, request);
    try {
      worker.postMessage({ id, method, args });
      return (await request.promise) as Awaited<ReturnType<Actions[K]>>;
    } finally {
      pending.delete(id);
    }
  }
  return { call, stop, terminal: terminal.promise, peekStatus: () => status };
}

export const listCopilotSessions: typeof listInCopilotThread = async (...args) => {
  const { call, stop } = connect();
  try {
    return await call('list', ...args);
  } finally {
    stop();
  }
};

export async function openCopilotThread({
  onStatus,
  ...config
}: Config & Pick<CopilotWorkerConfig, 'onStatus'>): Promise<Session> {
  const { call, stop, terminal, peekStatus } = connect(onStatus);
  try {
    await call('open', { ...config, env: buildSafeProcessEnv(config.env) });
  } catch (error) {
    stop();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    terminal,
    peekStatus,
    submit: (...args) => call('submit', ...args),
    snapshot: () => call('snapshot'),
    rename: (name) => call('rename', name),
    compact: () => call('compact'),
    withdraw: (id) => call('withdraw', id),
    abort: () => call('abort'),
    close: () => (closing ??= call('close').finally(stop)),
  };
}
