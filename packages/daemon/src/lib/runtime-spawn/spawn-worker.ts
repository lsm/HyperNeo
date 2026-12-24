import { spawnProcess } from './index.ts';
import type { SpawnProcess } from './types.ts';
import type { SpawnReply, SpawnRequest } from './worker-backend.ts';

const port = globalThis as unknown as {
  onmessage: (event: { data: SpawnRequest }) => void;
  postMessage(reply: SpawnReply): void;
};
type Running = {
  child: SpawnProcess;
  readers: Partial<Record<'stdout' | 'stderr', { cancel(): Promise<void> }>>;
};
const running = new Map<number, Running>();

function feed(id: number, text: string | null) {
  const input = running.get(id)?.child.stdin;
  try {
    if (text === null) input?.end();
    else input?.write(text);
    void Promise.resolve(input?.flush?.()).catch(() => {});
  } catch {}
}

async function forward(id: number, name: 'stdout' | 'stderr', { child, readers }: Running) {
  const reader = child[name]?.getReader();
  if (!reader) return;
  readers[name] = reader;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read())
      port.postMessage({ id, stream: name, chunk: next.value });
  } catch {
  } finally {
    port.postMessage({ id, stream: name });
  }
}

async function start({ id, args, options, stopped }: SpawnRequest & { args: string[] }) {
  const isStopped = () => !!stopped && Atomics.load(stopped, 0) === 1;
  if (isStopped()) return;
  try {
    const entry: Running = { child: spawnProcess(args, options), readers: {} };
    running.set(id, entry);
    if (isStopped()) entry.child.kill('SIGKILL');
    port.postMessage({ id, pid: entry.child.pid });
    const output = Promise.all([forward(id, 'stdout', entry), forward(id, 'stderr', entry)]);
    port.postMessage({ id, code: await entry.child.exited });
    await output;
    port.postMessage({ id, finished: true });
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    running.delete(id);
  }
}

port.onmessage = ({ data }) => {
  if (data.args) void start({ ...data, args: data.args });
  else if (data.input !== undefined) feed(data.id, data.input);
  else if (data.cancel)
    running
      .get(data.id)
      ?.readers[data.cancel]?.cancel()
      .catch(() => {});
  else running.get(data.id)?.child.kill(data.signal);
};
