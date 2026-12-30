import { access } from 'node:fs/promises';
import { spawnInWorker } from './runtime-spawn/index.ts';
import { collectWithMaxBuffer } from './utils/script-utils.ts';

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

type GitOptions = {
  env?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number | null;
};
export type GitReader = { raw(args: string[]): Promise<string> };

async function runGit<T>(
  folder: string,
  args: string[],
  readOutput: (stream: ReadableStream<Uint8Array> | null) => Promise<T>,
  { env, signal, timeoutMs = 10_000 }: GitOptions = {}
): Promise<T> {
  signal?.throwIfAborted();
  const proc = spawnInWorker(['git', ...args], {
    cwd: folder,
    ...(env && { env }),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const abort = () => proc.kill('SIGINT');
  signal?.addEventListener('abort', abort, { once: true });
  const timer = timeoutMs === null ? undefined : setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
  try {
    const [output, problem, code] = await Promise.all([
      readOutput(proc.stdout),
      collectWithMaxBuffer(proc.stderr, 16 * 1024),
      proc.exited,
    ]);
    signal?.throwIfAborted();
    if (code !== 0)
      throw new Error(problem.text.trim() || `git ${args[0]} exited with code ${code}`);
    return output;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function readGit(
  folder: string,
  args: string[],
  options?: GitOptions
): Promise<string> {
  const output = await runGit(
    folder,
    args,
    (stream) => collectWithMaxBuffer(stream, MAX_OUTPUT_BYTES),
    options
  );
  if (output.truncated)
    throw new Error(`git ${args[0]} printed more than ${MAX_OUTPUT_BYTES} bytes`);
  return output.text;
}

export function gitOutputHasRecordPrefix(
  folder: string,
  args: string[],
  prefix: string,
  options?: GitOptions
): Promise<boolean> {
  const needle = Buffer.from(`\0${prefix}`);
  return runGit(
    folder,
    args,
    async (stream) => {
      if (!stream) return false;
      let overlap = Buffer.from([0]);
      let found = false;
      for await (const chunk of stream) {
        if (found) continue;
        const bytes = Buffer.concat([overlap, chunk]);
        found = bytes.includes(needle);
        overlap = Buffer.from(bytes.subarray(Math.max(0, bytes.length - needle.length + 1)));
      }
      return found;
    },
    options
  );
}

export const gitReader = (folder: string, options?: GitOptions): GitReader => ({
  raw: (args) => readGit(folder, args, options),
});

export const requireRepositoryFolder = (folder: string) =>
  access(folder).catch(() => {
    throw new Error(`The repository folder ${folder} does not exist or cannot be read.`);
  });
