import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import type { ProcessingStateManager } from '../../../packages/daemon/src/lib/agent/processing-state-manager.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const network = globalThis.fetch;
globalThis.fetch = ((input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert(['127.0.0.1', 'localhost'].includes(url.hostname), 'external requests disabled');
  return network(input, init);
}) as typeof fetch;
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
const realpath = fs.realpath;
const held = Promise.withResolvers<string>();
try {
  await app.jobProcessor.stop();
  assert(![8399, 8499].includes(app.server.port));
  await app.spaceRuntimeService.ready();
  const repo = new NeoRepository(app.db.getDatabase());
  const id = repo.defaultBinding()?.sessionId ?? 'neo:10000000-0000-4000-8000-000000000001';
  if (!app.db.getSession(id))
    await app.db.createSession({
      id,
      title: 'Restart fixture',
      workspacePath: run,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      config: { queryMode: 'manual' },
      metadata: {
        messageCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    });
  repo.reserveBinding({ sessionId: id, kind: 'neo', projectId: null });
  const session = await app.sessionManager.getSession(id);
  const state = (session as unknown as { stateManager: ProcessingStateManager }).stateManager;
  await state.setProcessing('fixture-turn');
  const cli = async (command: string) => {
    const child = spawnProcess([process.execPath, resolve('packages/cli/main.ts'), command], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        HYPERNEO_SESSION_ID: 'deploy',
        HYPERNEO_SESSION_DOOR: join(run, 'data/session-door.sock'),
      },
    });
    const text = await new Response(child.stdout).text();
    assert(text.trim(), await new Response(child.stderr).text());
    return { code: await child.exited, ...JSON.parse(text) };
  };
  assert.equal((await cli('build')).health, 'ok');
  assert.equal((await cli('reserve-restart')).reason, 'neo_busy');
  let reads = 0;
  fs.realpath = ((path: string, ...args: unknown[]) => {
    if (path !== process.env.HYPERNEO_DATA_DIR) return Reflect.apply(realpath, fs, [path, ...args]);
    reads++;
    return held.promise;
  }) as typeof realpath;
  const start = Date.now();
  const build = await cli('build');
  const before = Date.now();
  const lease = await cli('reserve-restart');
  console.log({
    health: build.health,
    buildMs: before - start,
    reserveMs: Date.now() - before,
    granted: lease.ok,
  });
  assert.equal(build.health, 'fail');
  assert.equal(build.code, 1);
  assert(before - start < 5000);
  assert.equal(lease.ok, true);
  assert(Date.now() - before < 5000);
  assert.equal(lease.code, 0);
  assert.equal(lease.pid, process.pid);
  assert(lease.expiresAt > Date.now() && lease.expiresAt <= Date.now() + 15000);
  assert.equal((await cli('reserve-restart')).reason, 'updating');
  assert.equal(reads, 1);
  held.resolve(run);
  fs.realpath = realpath;
  assert.equal((await cli('build')).health, 'ok');
  console.log(
    'PASS healthy busy, stalled build, recovery lease, duplicate refusal, restored health'
  );
} finally {
  held.resolve(run);
  fs.realpath = realpath;
  await app.cleanup();
}
