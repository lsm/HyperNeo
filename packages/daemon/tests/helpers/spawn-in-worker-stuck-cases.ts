import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnInWorker } from '../../src/lib/runtime-spawn/index.ts';

const folder = mkdtempSync(join(tmpdir(), 'spawn-stuck-'));
const preload = join(folder, 'hold.ts');
writeFileSync(
  preload,
  `const start = Bun.spawn;
let held = false;
Bun.spawn = (...args) => {
  if (!held) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  held = true;
  return start(...args);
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
const run = (name: string) =>
  spawnInWorker(['sh', '-c', 'sleep 0.3; touch "$0"', marker(name)], { stdout: 'pipe' });

const stuck = run('stuck');
const queued = run('queued');
const kept = run('kept');
const started = performance.now();
await new Promise((done) => setTimeout(done, 100));
stuck.kill('SIGKILL');
queued.kill('SIGTERM');
queued.kill('SIGKILL');
const codes = await Promise.all([stuck.exited, queued.exited]);
const outputs = await Promise.all([stuck, queued].map(({ stdout }) => new Response(stdout).text()));
const stoppedMs = performance.now() - started;
const keptCode = await kept.exited;
await new Promise((done) => setTimeout(done, 500));
const ran = ['stuck', 'queued', 'kept'].filter((name) => existsSync(marker(name)));
rmSync(folder, { recursive: true, force: true });

console.log(
  JSON.stringify({
    codes,
    exitCodes: [stuck.exitCode, queued.exitCode],
    outputs,
    stoppedBeforeTheStartReturned: stoppedMs < 1_000,
    keptCode,
    ran,
  })
);
