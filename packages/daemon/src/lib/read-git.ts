import { spawnInWorker } from './runtime-spawn/index.ts';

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
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(problem.trim() || `git ${args[0]} exited with code ${code}`);
    return output;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export const gitReader = (folder: string, options?: GitOptions): GitReader => ({
  raw: (args) => readGit(folder, args, options),
});
