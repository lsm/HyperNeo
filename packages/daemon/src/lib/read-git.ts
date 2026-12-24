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

export async function readGit(
  folder: string,
  args: string[],
  { env, signal, timeoutMs = 10_000 }: GitOptions = {}
): Promise<string> {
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
      collectWithMaxBuffer(proc.stdout, MAX_OUTPUT_BYTES),
      collectWithMaxBuffer(proc.stderr, 16 * 1024),
      proc.exited,
    ]);
    signal?.throwIfAborted();
    if (code !== 0)
      throw new Error(problem.text.trim() || `git ${args[0]} exited with code ${code}`);
    if (output.truncated)
      throw new Error(`git ${args[0]} printed more than ${MAX_OUTPUT_BYTES} bytes`);
    return output.text;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export const gitReader = (folder: string, options?: GitOptions): GitReader => ({
  raw: (args) => readGit(folder, args, options),
});

export const requireRepositoryFolder = (folder: string) =>
  access(folder).catch(() => {
    throw new Error(`The repository folder ${folder} does not exist or cannot be read.`);
  });
