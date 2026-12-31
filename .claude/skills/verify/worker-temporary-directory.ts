import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, sep } from 'node:path';
import { createCodexDesktopAdapter } from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import { workerWorkEnvironment, workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_WORKER_ROOT = join(run, 'workers');
const project = join(run, 'project');
mkdirSync(project);
const captured = join(run, 'thread-start.json');
const job = 'completed-fixture-job';
const loc = workerWorkLocations(project, job);
const adapter = createCodexDesktopAdapter({
  statePath: join(run, 'codex-state.sqlite'),
  readSnapshot: async () => ({ roots: [], folders: [], threads: [] }),
  worktreesDir: join(run, 'codex-worktrees'),
  machine: hostname(),
  now: Date.now,
  homeDir: home,
  newId: () => 'synthetic-temp-worker',
  folderExists: existsSync,
  makeFolder: (folder) => { mkdirSync(folder, { recursive: true }); },
  gitCheckout: async () => ({ repo: project, linked: false }),
  spawn: () => { throw new Error('Unexpected process'); },
  appServer: async () => { throw new Error('Unexpected shared server'); },
  prepareDesktopProject: async () => 'synthetic-project',
  bootstrapServer: async () => ({
    call: async (method, params) => {
      if (method === 'thread/start') {
        writeFileSync(captured, JSON.stringify(params));
        return { thread: { id: 'synthetic-temp-worker' } };
      }
      return {};
    },
    close: () => {},
  }),
  startDesktopTurn: async () => 'synthetic-turn',
});
const request = {
  place: { machine: hostname(), folder: project, name: 'Temp proof' },
  title: 'Temporary workspace',
  message: 'Synthetic task',
  todoId: job,
  inPlace: true,
};
const context = { from: 'fixture', caller: { source: 'rpc' } } as const;
const worker = await adapter.start!(request, context);
assert(worker.ok, JSON.stringify(worker));
const config = JSON.parse(readFileSync(captured, 'utf8'));
const env = config.config.shell_environment_policy.set;
assert.equal(env.TMPDIR, loc.scratch);
assert.equal(env.TMP, loc.scratch);
assert.equal(env.TEMP, loc.scratch);
assert(existsSync(loc.scratch));
const jobless = workerWorkEnvironment(project);
assert.equal(Reflect.get(jobless, 'TMPDIR'), undefined);
const command = spawnSync(process.execPath, ['--no-env-file', '-e', `
  const { mkdtempSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  console.log(mkdtempSync(join(tmpdir(), 'worker-output-proof-')));
`], { env: { ...process.env, ...env }, encoding: 'utf8' });
assert.equal(command.status, 0, command.stderr);
assert(command.stdout.trim().startsWith(loc.scratch + sep), command.stdout);
const blockedJob = 'alias-fixture-job';
const outside = join(run, 'outside-temp');
mkdirSync(outside);
symlinkSync(outside, workerWorkLocations(project, blockedJob).scratch);
const blocked = await adapter.start!({ ...request, todoId: blockedJob }, context);
assert(!blocked.ok && /worker runtime roots|job scratch/i.test(blocked.detail ?? ''), JSON.stringify(blocked));
console.log('PASS: the unsandboxed worker inherited its job scratch for temporary files and a child process created a temporary directory there.');
