import { close } from 'node:fs';
import { runtimeWorkerUrl } from './runtime-worker-url.ts';

export type ArtifactOpen =
  | { accepted: true; fd: number }
  | { accepted: false; reason: 'safe_open_unavailable' | 'unsafe_path'; errno?: number };

type Reply = { id: number; result: ArtifactOpen };
const unavailable = { accepted: false, reason: 'safe_open_unavailable' } as const;
type OpenWorker = Worker & { ref?(): void; unref?(): void };
let active: OpenWorker | undefined;
let sequence = 0;
const pending = new Map<number, (result: ArtifactOpen) => void>();

function startWorker() {
  const worker: OpenWorker = new Worker(
    runtimeWorkerUrl(
      './artifact-open-worker.ts',
      './daemon/src/lib/artifact-open-worker.ts',
      import.meta.url
    ).toString(),
    { type: 'module' }
  );
  const reset = () => {
    if (active !== worker) return;
    active = undefined;
    for (const resolve of pending.values()) resolve(unavailable);
    pending.clear();
    worker.terminate();
  };
  worker.onerror = reset;
  worker.addEventListener('close', reset);
  worker.onmessage = ({ data }: MessageEvent<Reply>) => {
    const resolve = pending.get(data.id);
    pending.delete(data.id);
    if (!pending.size) worker.unref?.();
    if (resolve) resolve(data.result);
    else if (data.result.accepted) close(data.result.fd, () => {});
  };
  return worker;
}

export function openArtifact(root: string, segments: string[]): Promise<ArtifactOpen> {
  return new Promise((resolve) => {
    const id = ++sequence;
    try {
      const worker = (active ??= startWorker());
      if (!pending.size) worker.ref?.();
      pending.set(id, resolve);
      worker.postMessage({ id, root, segments });
    } catch {
      pending.delete(id);
      if (!pending.size) active?.unref?.();
      resolve(unavailable);
    }
  });
}
