import { spawnInWorker } from './runtime-spawn/index.ts';

export async function readGit(folder: string, args: string[], timeoutMs = 10_000): Promise<string> {
  const proc = spawnInWorker(['git', ...args], { cwd: folder, stdout: 'pipe', stderr: 'ignore' });
  const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
  try {
    const [output, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} exited with code ${code}`);
    return output;
  } finally {
    clearTimeout(timer);
  }
}
