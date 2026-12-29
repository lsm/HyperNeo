import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage<AbortSignal>();

export class CleanupTimeout extends Error {}

export const cleanupSignal = () => current.getStore();

export async function withCleanupDeadline<T>(
  run: () => Promise<T>,
  parent?: AbortSignal,
  ms = 30_000
): Promise<T> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => controller.abort(new CleanupTimeout('Cleanup timed out')), ms);
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', abort);
  try {
    return await Promise.race([stopped.promise, current.run(signal, run)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
