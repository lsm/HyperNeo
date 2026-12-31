import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { outputs, prepareWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { setOutputSessionCheck } from '../../../packages/daemon/src/lib/work-cleanup/outputs.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_WORKER_ROOT = join(run, 'workers');
const source = join(run, 'package-source');
mkdirSync(source);
const packageName = 'cleanup-npm-fixture';
const executable = 'index.js';
const bin = join(source, executable);
const original = '#!/usr/bin/env node\nconsole.log("original fixture");\n';
writeFileSync(bin, original);
chmodSync(bin, 0o755);
writeFileSync(join(source, 'package.json'), JSON.stringify({
  name: packageName, version: '1.0.0', bin: { [packageName]: executable }, files: [executable],
}));
const userConfig = join(run, 'user.npmrc');
const globalConfig = join(run, 'global.npmrc');
writeFileSync(userConfig, '');
writeFileSync(globalConfig, '');
const env = {
  HOME: process.env.HOME!,
  PATH: process.env.PATH!,
  TMPDIR: process.env.TMPDIR!,
  npm_config_userconfig: userConfig,
  npm_config_globalconfig: globalConfig,
  npm_config_offline: 'true',
  npm_config_ignore_scripts: 'true',
  npm_config_update_notifier: 'false',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
};
const pack = execFileSync('npm', ['pack', '--silent'], {
  cwd: source, env: { ...env, npm_config_cache: join(run, 'packing-cache') }, encoding: 'utf8',
}).trim();
assert.equal(pack, `${packageName}-1.0.0.tgz`);
const tarball = join(source, pack);
const digest = createHash('sha512').update(readFileSync(tarball)).digest('hex');
const folder = join(run, 'worker');
const job = 'archived-output';
mkdirSync(folder);
await prepareWorkerOutputs(folder, job);
const [builds, scratch] = outputs(folder, job);
const cache = join(builds, 'npm');
const npm = execFileSync('npm', ['exec', '--yes', '--package', tarball, '--', packageName],
  { cwd: folder, env: { ...env, npm_config_cache: cache }, encoding: 'utf8' });
assert.equal(npm.trim(), 'original fixture');
const archive = (key: string) =>
  join(cache, '_cacache/content-v2/sha512', key.slice(0, 2), key.slice(2, 4), key.slice(4));
const cachedTarball = archive(digest);
assert(existsSync(cachedTarball));
const unrelated = 'unrelated npm cache bytes';
const otherArchive = archive(createHash('sha512').update(unrelated).digest('hex'));
mkdirSync(dirname(otherArchive), { recursive: true });
writeFileSync(otherArchive, unrelated);
const evidence = join(scratch, 'proof.txt');
writeFileSync(evidence, 'persistent evidence');
const rows = [{ folder, job, owners: [] }];

const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const call = app.db.gateway.call.bind(app.db.gateway);
  app.db.gateway.call = async (...args) => args[1] === 'finishedOutputs' ? rows : call(...args);
  setOutputSessionCheck(app.db, async () => false);
  const sweep = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const [installation] = readdirSync(join(cache, '_npx'));
  assert(installation);
  const install = join(cache, '_npx', installation);
  const edited = join(install, 'node_modules', packageName, executable);
  const localEdit = original.replace('original fixture', 'modified fixture');
  writeFileSync(edited, localEdit);
  const lockfile = join(install, 'package-lock.json');
  chmodSync(lockfile, 0o600);
  const first = await sweep.execute({}, { source: 'rpc', principal: 'local' });
  assert(first.outputs.retained_contents?.some((row: {directory: string; files: number}) =>
    row.directory === builds && row.files > 0));
  assert(!existsSync(otherArchive), 'An owner-only lock prevented unrelated cache reclamation.');
  assert(existsSync(cachedTarball), 'A retained npm installation lost its verification archive.');
  chmodSync(lockfile, 0o664);
  mkdirSync(dirname(otherArchive), { recursive: true });
  writeFileSync(otherArchive, unrelated);
  await sweep.execute({}, { source: 'rpc', principal: 'local' });
  assert(existsSync(cachedTarball), 'A group-writable lock removed the source archive.');
  assert(existsSync(otherArchive), 'A group-writable lock should keep unverified sources.');
  chmodSync(lockfile, 0o600);
  const changed = JSON.parse(readFileSync(lockfile, 'utf8'));
  changed.packages['node_modules/' + packageName].integrity =
    'sha512-' + createHash('sha512').update(unrelated).digest('base64');
  writeFileSync(lockfile, JSON.stringify(changed, null, 2) + '\n');
  mkdirSync(dirname(otherArchive), { recursive: true });
  writeFileSync(otherArchive, unrelated);
  await sweep.execute({}, { source: 'rpc', principal: 'local' });
  assert(existsSync(cachedTarball), 'A changed visible lock removed the original source archive.');
  assert(existsSync(otherArchive), 'Disagreeing lockfiles should keep both archives.');
  writeFileSync(lockfile, '{}');
  mkdirSync(dirname(otherArchive), { recursive: true });
  writeFileSync(otherArchive, unrelated);
  await sweep.execute({}, { source: 'rpc', principal: 'local' });
  assert(existsSync(cachedTarball), 'Unreadable installation metadata discarded a source archive.');
  assert(existsSync(otherArchive), 'Cleanup discarded an archive while installation references were unknown.');
  assert.equal(readFileSync(edited, 'utf8'), localEdit);
  assert.equal(readFileSync(evidence, 'utf8'), 'persistent evidence');
  console.log('PASS: preserved a retained npm installation’s source archive and removed unrelated cache data.');
} finally {
  await app.cleanup();
}
