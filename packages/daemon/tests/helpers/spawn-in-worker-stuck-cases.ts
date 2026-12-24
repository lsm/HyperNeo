import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnInWorker } from '../../src/lib/runtime-spawn/index.ts';

const folder = mkdtempSync(join(tmpdir(), 'spawn-stuck-'));
const preload = join(folder, 'hold.ts');
writeFileSync(
  preload,
  `const start = Bun.spawn;
Bun.spawn = (args, options) => {
  if (args.at(-1) === 'held') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  return start(args, options);
};
`
);
const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(address: string | URL, options?: WorkerOptions) {
    super(address, { ...options, preload: [preload] });
  }
} as typeof Worker;

const marker = (name: string) => join(folder, name);
const run = (name: string, seconds: number, held?: 'held') =>
  spawnInWorker(
    ['sh', '-c', 'sleep "$1"; touch "$0"', marker(name), String(seconds), ...(held ? [held] : [])],
    { stdout: 'pipe' }
  );
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number) => {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return stdout.trim() !== '' && !stdout.trim().startsWith('Z');
};
const stopped = async (...commands: ReturnType<typeof run>[]) => {
  const started = performance.now();
  const codes = await Promise.all(commands.map(({ exited }) => exited));
  const outputs = await Promise.all(commands.map(({ stdout }) => new Response(stdout).text()));
  return {
    codes,
    exitCodes: commands.map(({ exitCode }) => exitCode),
    outputs,
    atOnce: performance.now() - started < 700,
  };
};

const running = spawnInWorker(['sleep', '20'], { stdout: 'pipe' });
const ending = spawnInWorker(['sleep', '20'], { stdout: 'pipe' });
while (!running.pid || !ending.pid) await pause(5);
const pids = [running.pid, ending.pid];
const aliveBefore = pids.filter(alive).length;
const stuck = run('stuck', 0.3, 'held');
const queued = run('queued', 0.3);
const later = run('later', 0, 'held');
const kept = run('kept', 0);
await pause(100);
running.kill('SIGKILL');
ending.kill('SIGTERM');
stuck.kill('SIGKILL');
queued.kill('SIGTERM');
queued.kill('SIGKILL');
const whileStuck = await stopped(running, stuck, queued);
await pause(100);
const stillAlive = pids.filter(alive).length;
const codesAfter = await Promise.all([ending.exited, later.exited, kept.exited]);
await pause(500);
const ran = ['stuck', 'queued', 'later', 'kept'].filter((name) => existsSync(marker(name)));
rmSync(folder, { recursive: true, force: true });

console.log(JSON.stringify({ aliveBefore, whileStuck, stillAlive, codesAfter, ran }));
