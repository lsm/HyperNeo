import { withoutCopiedClaudeToken } from '../copied-claude-token.ts';
import { runtimeWorkerUrl } from '../runtime-worker-url.ts';
import type { SpawnFn, SpawnOptions, SpawnSignal } from './types.ts';

type Output = 'stdout' | 'stderr';
export type SpawnRequest = {
  id: number;
  args?: string[];
  options?: SpawnOptions;
  stopped?: Int32Array;
  cancel?: Output;
  input?: string | null;
  signal?: SpawnSignal;
};
export type SpawnReply = {
  id: number;
  pid?: number;
  stream?: Output;
  chunk?: Uint8Array;
  code?: number;
  error?: string;
  finished?: true;
};
const STOPPED_CODES = { SIGINT: 130, SIGKILL: 137, SIGTERM: 143 } as const;
type Child = { reply(reply: SpawnReply): void };
type SpawnWorker = Worker & { ref?(): void; unref?(): void };

export function createWorkerSpawn(): SpawnFn {
  const children = new Map<number, Child>();
  let active: SpawnWorker | undefined;
  let sequence = 0;

  const forget = (id: number) => {
    children.delete(id);
    if (!children.size) active?.unref?.();
  };
  const startWorker = () => {
    const worker: SpawnWorker = new Worker(
      runtimeWorkerUrl(
        './spawn-worker.ts',
        './daemon/src/lib/runtime-spawn/spawn-worker.ts',
        import.meta.url
      ).toString(),
      { type: 'module' }
    );
    const reset = () => {
      if (active !== worker) return;
      active = undefined;
      for (const [id, child] of [...children]) child.reply({ id, error: 'Spawn worker stopped' });
      worker.terminate();
    };
    worker.onerror = reset;
    worker.addEventListener('close', reset);
    worker.onmessage = ({ data }: MessageEvent<SpawnReply>) => children.get(data.id)?.reply(data);
    return worker;
  };

  return (args, options = {}) => {
    const id = ++sequence;
    const worker = (active ??= startWorker());
    const send = (request: Omit<SpawnRequest, 'id'>) => {
      if (children.has(id)) worker.postMessage({ id, ...request });
    };
    const controllers: Partial<Record<Output, ReadableStreamDefaultController<Uint8Array>>> = {};
    const open = (name: Output) =>
      new ReadableStream<Uint8Array>({
        start: (controller) => void (controllers[name] = controller),
        cancel: () => {
          delete controllers[name];
          send({ cancel: name });
        },
      });
    const close = (name: Output) => {
      controllers[name]?.close();
      delete controllers[name];
    };
    const stdout = options.stdout === 'ignore' ? null : open('stdout');
    const stderr = options.stderr === 'pipe' ? open('stderr') : null;
    const stopped = new Int32Array(new SharedArrayBuffer(4));
    let pid: number | undefined;
    let exitCode: number | null = null;
    const { promise: exited, resolve, reject } = Promise.withResolvers<number>();
    exited.catch(() => {});

    if (!children.size) worker.ref?.();
    children.set(id, {
      reply: (reply) => {
        if (reply.pid !== undefined) pid = reply.pid;
        if (reply.stream && reply.chunk) controllers[reply.stream]?.enqueue(reply.chunk);
        else if (reply.stream) close(reply.stream);
        if (reply.code !== undefined) {
          exitCode = reply.code;
          resolve(reply.code);
        }
        if (reply.error !== undefined) reject(new Error(reply.error));
        if (reply.error === undefined && !reply.finished) return;
        close('stdout');
        close('stderr');
        forget(id);
      },
    });
    send({ args, stopped, options: { ...options, env: options.env ?? currentEnv() } });

    return {
      get pid() {
        return pid;
      },
      stdin: options.stdin && {
        write: (text) => send({ input: text }),
        end: () => send({ input: null }),
      },
      stdout,
      stderr,
      exited,
      get exitCode() {
        return exitCode;
      },
      kill: (signal = 'SIGTERM') => {
        if (!children.has(id)) return;
        if (pid === undefined) {
          Atomics.store(stopped, 0, 1);
          send({ signal });
        } else {
          try {
            process.kill(pid, signal);
          } catch {}
          if (signal !== 'SIGKILL') return;
        }
        children.get(id)?.reply({ id, code: STOPPED_CODES[signal], finished: true });
      },
    };
  };
}

function currentEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(withoutCopiedClaudeToken(process.env)).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]]
    )
  );
}
