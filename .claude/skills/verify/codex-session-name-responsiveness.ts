import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as asyncFs from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { mock, spyOn } from 'bun:test';
import * as adapter from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [first, second] = process.argv.slice(2);
const scenario = second ? first : 'naming';
assert(scenario === 'naming' || scenario === 'reuse' || scenario === 'create');
const run = resolve(second ?? first);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const folder = join(run, 'project');
const realFolder = join(run, 'project-target');
const statePath = join(run, 'home/.codex/state_5.sqlite');
fs.mkdirSync(realFolder);
fs.symlinkSync(realFolder, folder);
fs.mkdirSync(join(run, 'home/.codex'));
fs.mkdirSync(join(run, 'evidence'));
for (const name of ['codex', 'gh', 'open']) {
  fs.writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
}
const state = new Database(statePath);
state.exec(`
  CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT,
    source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
  CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
  CREATE TABLE project_roots (project_id TEXT, path TEXT);
`);
state.close();
const projectHash = createHash('sha256').update(realFolder).digest('hex');
const lockFile = `${statePath}.hyperneo-session-names-${projectHash}.lock`;
const model = 'gpt-6.1-sol';
const effort = 'medium';
const names: unknown[] = [];
const listCursors: unknown[] = [];
const projectCreates: unknown[] = [];
const create = adapter.createCodexDesktopAdapter;
mock.module('../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts', () => ({
  ...adapter,
  createCodexDesktopAdapter: (deps: Parameters<typeof create>[0]) =>
    create({
      ...deps,
      statePath,
      desktopSocketPath: undefined,
      prepareExecution: undefined,
      gitCheckout: async () => null,
      bootstrapServer: async () => ({
        call: async (method, params) => {
          if (method === 'model/list')
            return {
              data: [
                {
                  id: model,
                  model,
                  displayName: 'Synthetic',
                  isDefault: true,
                  supportedReasoningEfforts: [{ reasoningEffort: effort }],
                },
              ],
              nextCursor: null,
            };
          if (method === 'project/list') {
            listCursors.push(params.cursor);
            if (scenario === 'create') return { data: [] };
            if (params.cursor === 'next') {
              return { data: [{ id: 'matched-project', roots: [{ path: folder }] }] };
            }
            return { data: [{ id: 'other-project', roots: [{ path: run }] }], nextCursor: 'next' };
          }
          if (method === 'project/create') {
            projectCreates.push(params);
            return { project: { id: 'new-project' } };
          }
          if (method === 'thread/start') {
            if (scenario !== 'naming') {
              assert.equal(
                params.projectId,
                scenario === 'reuse' ? 'matched-project' : 'new-project'
              );
            }
            return { thread: { id: 'synthetic' }, model, reasoningEffort: effort };
          }
          assert.equal(method, 'thread/name/set');
          assert(fs.existsSync(lockFile), 'Naming must hold the existing canonical lock file');
          names.push(params.name);
          return {};
        },
        close: () => {},
      }),
      prepareDesktopProject:
        scenario === 'naming' ? async () => 'synthetic' : deps.prepareDesktopProject,
      startDesktopTurn: async () => 'opening-turn',
    }),
}));

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({
      port: 0,
      host: '127.0.0.1',
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: run,
    }),
    disableWorktrees: true,
  },
  verbose: false,
});
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const rpc = async (name: string, input = {}) => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)],
      {
        env: { ...process.env, VERIFY_PORT: String(app.server.port) },
        stdout: 'pipe',
        stderr: 'inherit',
      }
    );
    const [body, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    assert.equal(code, 0, body);
    return JSON.parse(body).reply;
  };
  const lookup = Promise.withResolvers<void>();
  const delayMs = 1_600;
  let delayedLookups = 0;
  let synchronousLookups = 0;
  let pending = false;
  const lookupCaller = scenario === 'naming' ? 'lockCodexSessionName' : 'ensureCodexDesktopProject';
  const delayLookup = (path: unknown) => {
    if (path !== folder || !new Error().stack?.includes(lookupCaller)) return false;
    delayedLookups++;
    pending = true;
    lookup.resolve();
    return true;
  };
  const syncRealpath = fs.realpathSync;
  const asyncRealpath = asyncFs.realpath;
  const syncSpy = spyOn(fs, 'realpathSync').mockImplementation((path, options) => {
    if (new Error().stack?.includes(lookupCaller)) synchronousLookups++;
    if (delayLookup(path)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      pending = false;
    }
    return syncRealpath(path, options);
  });
  const asyncSpy = spyOn(asyncFs, 'realpath').mockImplementation(async (path, options) => {
    if (delayLookup(path)) {
      await new Promise((done) => setTimeout(done, delayMs));
      pending = false;
    }
    return asyncRealpath(path, options);
  });
  let blocksOverOneSecond = 0;
  let longestBlockMs = 0;
  let tick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const block = now - tick - 10;
    tick = now;
    if (block >= 1_000) blocksOverOneSecond++;
    longestBlockMs = Math.max(longestBlockMs, block);
  }, 10);
  try {
    const start = rpc('work.start', {
      adapter: 'codex-desktop',
      model,
      effort,
      place: { machine: hostname(), folder, name: 'Synthetic' },
      title: 'Synthetic worker',
      message: 'Synthetic instruction',
    }).finally(() => lookup.resolve());
    const health = lookup.promise.then(async () => {
      const reply = await rpc('rpc:system.health');
      assert.equal(reply.status, 'ok');
      return pending;
    });
    const [outcome, healthDuringLookup] = await Promise.all([start, health]);
    const timing = {
      delayedLookups,
      synchronousLookups,
      blocksOverOneSecond,
      longestBlockMs: Math.round(longestBlockMs),
      healthDuringLookup,
    };
    console.log(JSON.stringify(timing));
    fs.writeFileSync(
      join(run, 'evidence', 'codex-session-name-responsiveness.json'),
      JSON.stringify(timing)
    );
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.value.title, 'Codex project 1');
    assert.deepEqual(names, ['Codex project 1']);
    if (scenario !== 'naming') {
      assert.deepEqual(listCursors, scenario === 'reuse' ? [undefined, 'next'] : [undefined]);
      assert.deepEqual(
        projectCreates,
        scenario === 'reuse'
          ? []
          : [
              {
                idempotencyKey: `hyperneo:${realFolder}`,
                name: 'project-target',
                roots: [{ path: realFolder }],
              },
            ]
      );
    }
    assert.equal(delayedLookups, 1);
    assert.equal(synchronousLookups, 0);
    assert.equal(blocksOverOneSecond, 0);
    assert(longestBlockMs < 500, `Longest heartbeat gap: ${longestBlockMs} ms`);
    assert.equal(healthDuringLookup, true);
  } finally {
    clearInterval(timer);
    asyncSpy.mockRestore();
    syncSpy.mockRestore();
  }
} finally {
  await app.cleanup();
}
