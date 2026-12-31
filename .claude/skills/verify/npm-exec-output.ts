import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, lstatSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
const edited = original.replace('original', 'modified');
assert.equal(original.length, edited.length);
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
const outside = join(run, 'outside.txt');
writeFileSync(outside, 'unrelated file');
const rows = ['pristine', 'edited', 'linked', 'permissions', 'lock-edit', 'missing-lock'].map(job => ({ folder: join(run, job), job, owners: [] }));
const installs = [];
for (const { folder, job } of rows) {
  mkdirSync(folder);
  await prepareWorkerOutputs(folder, job);
  const [builds, scratch] = outputs(folder, job);
  const cache = join(builds, 'npm');
  const npm = execFileSync('npm', ['exec', '--yes', '--package', tarball, '--', packageName],
    { cwd: folder, env: { ...env, npm_config_cache: cache }, encoding: 'utf8' });
  assert.equal(npm.trim(), 'original fixture');
  const [name] = readdirSync(join(cache, '_npx'));
  assert.match(name!, /^[0-9a-f]{16}$/);
  const install = join(cache, '_npx', name!);
  const entry = join(install, 'node_modules', packageName, executable);
  const cachedTarball = join(cache, '_cacache/content-v2/sha512', digest.slice(0, 2), digest.slice(2, 4), digest.slice(4));
  assert(existsSync(cachedTarball));
  const evidence = join(scratch, 'proof.txt');
  writeFileSync(evidence, 'persistent evidence');
  if (job === 'edited') writeFileSync(entry, edited);
  if (job === 'permissions') chmodSync(entry, 0o700);
  if (job === 'lock-edit') {
    const lockfile = join(install, 'package-lock.json');
    const lock = JSON.parse(readFileSync(lockfile, 'utf8'));
    lock.packages['node_modules/' + packageName].license = 'local change';
    writeFileSync(lockfile, JSON.stringify(lock, null, 2) + '\n');
  }
  if (job === 'linked') {
    const link = join(install, 'node_modules/.bin', packageName);
    unlinkSync(link);
    symlinkSync(outside, link);
  }
  if (job === 'missing-lock') unlinkSync(join(install, 'node_modules/.package-lock.json'));
  installs.push({ install, entry, cachedTarball, evidence, builds });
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
  setOutputSessionCheck(app.db, async () => false);
  const sweep = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const first = await sweep.execute({}, { source: 'rpc', principal: 'local' });
  assert(first.outputs.retained_contents?.some((row: {directory: string; files: number}) =>
    row.directory === installs[0]!.builds && row.files > 0));
  assert(!existsSync(installs[0]!.install), 'The confirmed npm exec installation remained on disk.');
  assert.equal(readFileSync(installs[1]!.entry, 'utf8'), edited);
  assert(existsSync(installs[1]!.cachedTarball), 'The kept installation lost its verification archive.');
  assert(existsSync(installs[2]!.install), 'The installation with an unverified link was removed.');
  assert.equal(readFileSync(outside, 'utf8'), 'unrelated file');
  assert.equal(lstatSync(installs[3]!.entry).mode & 0o777, 0o700);
  assert(existsSync(installs[3]!.cachedTarball));
  assert(existsSync(installs[4]!.install));
  assert.match(readFileSync(join(installs[4]!.install, 'package-lock.json'), 'utf8'), /local change/);
  assert(existsSync(installs[5]!.install));
  assert(existsSync(installs[0]!.cachedTarball), 'The first pass discarded the installation source during verification.');
  await sweep.execute({}, { source: 'rpc', principal: 'local' });
  assert(!existsSync(installs[0]!.cachedTarball), 'An unused source archive remained after the installation was reclaimed.');
  for (const { evidence } of installs) assert.equal(readFileSync(evidence, 'utf8'), 'persistent evidence');
  console.log('PASS: removed a confirmed npm exec installation and retained the locally edited installation, its verification archive, the unverified link, and the evidence files.');
} finally {
  await app.cleanup();
}
