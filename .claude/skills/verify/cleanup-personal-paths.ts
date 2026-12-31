import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { outputs, prepareWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { setOutputSessionCheck } from '../../../packages/daemon/src/lib/work-cleanup/outputs.ts';
import { hasSessionReference, OpenSessionPathPermissionDenied } from '../../../packages/daemon/src/lib/work-cleanup/session-paths.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
assert.equal(process.platform, 'darwin');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_WORKER_ROOT = join(run, 'workers');

const safe = join(run, 'ordinary');
mkdirSync(safe);
const personal = ['Documents', 'Movies', 'Music', 'Pictures'].map((folder) => join(home, folder, 'fixture'));
const aliases = personal.map((path, index) => {
  mkdirSync(path, { recursive: true });
  const alias = join(safe, 'personal-' + index);
  symlinkSync(path, alias);
  return alias;
});
const physical = join(safe, 'managed');
const managedAlias = join(safe, 'managed-alias');
mkdirSync(physical);
symlinkSync(physical, managedAlias);
for (const path of [...personal, ...aliases])
  await assert.rejects(hasSessionReference(physical, new Set([path]), safe), OpenSessionPathPermissionDenied, 'Lookup escaped the allowlist: ' + (personal.includes(path) ? 'direct' : 'alias'));
assert(await hasSessionReference(physical, new Set([managedAlias]), safe));

const spawn = Bun.spawn;
try {
  Bun.spawn = new Proxy(spawn, {
    apply(target, receiver, args) {
      if (Array.isArray(args[0]) && args[0][0] === '/usr/bin/sandbox-exec')
        throw Object.assign(new Error('fixture sandbox unavailable'), { code: 'ENOENT' });
      return Reflect.apply(target, receiver, args);
    },
  });
  await assert.rejects(
    hasSessionReference(physical, new Set([managedAlias]), safe),
    OpenSessionPathPermissionDenied
  );
  Bun.spawn = new Proxy(spawn, {
    apply(target, receiver, args) {
      if (Array.isArray(args[0]) && args[0][0] === '/usr/bin/sandbox-exec')
        args[0][2] = '(reject)';
      return Reflect.apply(target, receiver, args);
    },
  });
  await assert.rejects(
    hasSessionReference(physical, new Set([managedAlias]), safe),
    OpenSessionPathPermissionDenied
  );
  Bun.spawn = new Proxy(spawn, {
    apply(target, receiver, args) {
      if (Array.isArray(args[0]) && args[0][0] === '/usr/bin/sandbox-exec')
        args[0] = ['/usr/bin/false'];
      return Reflect.apply(target, receiver, args);
    },
  });
  await assert.rejects(
    hasSessionReference(physical, new Set([managedAlias]), safe),
    /^Error: Could not resolve open session paths$/
  );
} finally {
  Bun.spawn = spawn;
}
assert(await hasSessionReference(physical, new Set([managedAlias]), safe));

const rows = ['protected', 'unrelated'].map((name) => ({ folder: join(run, name), owners: [] }));
const [held, removable] = rows.map(({folder}) => outputs(folder)[0]);
for (const {folder} of rows) {
  mkdirSync(folder);
  await prepareWorkerOutputs(folder);
  const [builds, scratch] = outputs(folder);
  writeFileSync(join(builds, 'compiled.o'), 'rebuildable');
  writeFileSync(join(scratch, 'evidence.txt'), 'keep');
}
const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const call = app.db.gateway.call.bind(app.db.gateway);
  app.db.gateway.call = async (...args) => args[1] === 'finishedOutputs' ? rows : call(...args);
  setOutputSessionCheck(app.db, (candidate, workspace, original) =>
    hasSessionReference(candidate, new Set(workspace === rows[0].folder ? [aliases[0]] : [managedAlias]), workspace, original ? [original] : undefined));
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const result = await operation.execute({}, { source: 'rpc', principal: 'local' });
  assert(existsSync(join(held, 'compiled.o')));
  assert(!existsSync(removable));
  assert(result.outputs.session_permission_denied.some((entry: {directory: string}) => entry.directory === held));
  for (const {folder} of rows) assert(existsSync(join(outputs(folder)[1], 'evidence.txt')));
  console.log('PASS: protected four personal directories and their symlink aliases, distinguished unavailable sandbox starts from lookup failures, held the uncertain output, reclaimed its sibling, and preserved evidence.');
} finally {
  await app.cleanup();
}
