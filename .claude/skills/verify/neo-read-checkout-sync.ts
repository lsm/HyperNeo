process.env.HYPERNEO_SPACE ??= 'on';
import { spyOn } from 'bun:test';
import { createLocalSocket } from "../../../packages/daemon/src/lib/pairing/local-credential.ts";
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lutimesSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { ExternalEventExtensionConfigStore } from '../../../packages/daemon/src/lib/external-events/extension-config-store.ts';
import { GitHubEventExtension } from '../../../packages/daemon/src/lib/external-events/github/github-event-extension.ts';
import { getNeoReadCheckoutPath } from '../../../packages/daemon/src/lib/neo/packs/coding/read-checkout-path.ts';

const [mode, directory] = process.argv.slice(2);
assert(['before', 'verify', 'recovery', 'oversized'].includes(mode));
const run = resolve(directory);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.GH_TOKEN, undefined);
assert.equal(process.env.GITHUB_TOKEN, undefined);
assert(!existsSync(join(run, 'data')));
for (const name of ['bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin', 'du'), '#!/bin/sh\nexit 127\n', { mode: 0o700 });
const sizeFixture = join(getNeoReadCheckoutPath('synthetic', 'neo-read-proof'), '.git', 'size-fixture');
const realLstat = fs.lstat;
let allocatedGiB = 6;
let restoreLstat: (() => void) | undefined;
if (mode === 'oversized') {
  const mock = spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    const stats = await realLstat(...args);
    if (String(args[0]) === sizeFixture) stats.blocks = allocatedGiB * 1024 ** 3 / 512;
    return stats;
  });
  restoreLstat = () => mock.mockRestore();
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const origin = join(run, 'origin.git'), publisher = join(run, 'publisher'), human = join(run, 'human');
git(run, 'init', '--bare', '--initial-branch=main', origin);
git(run, 'init', '--initial-branch=main', publisher);
git(publisher, 'config', 'user.name', 'Synthetic proof');
git(publisher, 'config', 'user.email', 'proof@example.invalid');
writeFileSync(join(publisher, 'answer.txt'), 'version one\n');
git(publisher, 'add', 'answer.txt'); git(publisher, 'commit', '-m', 'Synthetic initial default head');
git(publisher, 'remote', 'add', 'origin', origin); git(publisher, 'push', 'origin', 'main');
git(run, 'clone', origin, human);
writeFileSync(join(human, 'answer.txt'), 'human uncommitted work\n');
const snapshot = () => ({ head: git(human, 'rev-parse', 'HEAD'), remote: git(human, 'rev-parse', 'origin/main'), bytes: readFileSync(join(human, 'answer.txt'), 'utf8'), status: git(human, 'status', '--porcelain') });
const before = snapshot(), initial = git(publisher, 'rev-parse', 'HEAD');
writeFileSync(join(run, 'home', '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = git@github.com:synthetic/neo-read-proof.git\n`);
writeFileSync(join(run, 'bin', 'gh'), `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process');
const args = process.argv.slice(2), root = ${JSON.stringify(run)};
if (args[0] !== 'api') process.exit(2);
const path = args.find(a=>a.startsWith('/repos/') || a === '/user');
if (!path) process.exit(2);
let body=[];
if(path==='/user') body={login:'synthetic'};
else if(path==='/repos/synthetic/neo-read-proof') body={default_branch:'main'};
else if(path==='/repos/synthetic/neo-read-proof/git/ref/heads/main') body={object:{sha:cp.execFileSync('git',['--git-dir',root+'/origin.git','rev-parse','refs/heads/main'],{encoding:'utf8'}).trim()}};
else if(path.includes('/check-runs')) body={check_runs:[]};
else if(!path.startsWith('/repos/synthetic/neo-read-proof/')) process.exit(2);
fs.appendFileSync(root+'/evidence/requests.jsonl',JSON.stringify({path})+'\\n');
if(args.includes('--include')) process.stdout.write('HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\nX-RateLimit-Remaining: 4900\\r\\n\\r\\n');
process.stdout.write(JSON.stringify(body));
`, { mode: 0o700 });
const gitExecutable = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
writeFileSync(join(run, 'bin', 'git'), `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(run, 'evidence', 'git.jsonl'))}, JSON.stringify({cwd:process.cwd(),args})+'\\n');
if (args.includes('clone') && fs.existsSync(${JSON.stringify(join(run, 'stall-clone'))})) {
  const target = args.at(-1);
  fs.mkdirSync(target + '/.git', {recursive: true});
  fs.writeFileSync(target + '/.git/config', 'incomplete clone');
  fs.writeFileSync(${JSON.stringify(join(run, 'clone-target'))}, target);
  await new Promise(resolve => setTimeout(resolve, 10000));
  process.exit(1);
}
if (args.includes('fetch') && fs.existsSync(${JSON.stringify(join(run, 'interrupt-fetch'))})) {
  fs.writeFileSync('.git/objects/pack/tmp_pack_interrupted', 'incomplete pack');
  process.stderr.write('Synthetic interrupted fetch\\n');
  process.exit(1);
}
if (args.includes('fetch') && fs.existsSync(${JSON.stringify(join(run, 'stall-fetch'))})) {
  fs.writeFileSync('.git/objects/pack/tmp_pack_deadline', 'incomplete pack');
  const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {stdio: 'inherit'});
  fs.writeFileSync(${JSON.stringify(join(run, 'fetch-child'))}, String(child.pid));
  fs.writeFileSync(${JSON.stringify(join(run, 'fetch-parent'))}, String(process.pid));
  await new Promise(resolve => child.on('exit', resolve));
  process.exit(1);
}
const result = cp.spawnSync(${JSON.stringify(gitExecutable)}, args, {stdio:'inherit',env:process.env});
if (${JSON.stringify(mode)} === 'oversized' && args.includes('clone') && result.status === 0)
  fs.writeFileSync(args.at(-1) + '/.git/size-fixture', 'synthetic allocated blocks');
process.exit(result.status ?? 1);
`, { mode: 0o700 });
const gitCalls = () => readFileSync(join(run, 'evidence', 'git.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as {cwd:string;args:string[]}).filter(call => call.args.includes('core.hooksPath=/dev/null'));
async function withShortGitDeadline(poll: () => Promise<unknown>) {
  const setTimer = globalThis.setTimeout;
  globalThis.setTimeout = new Proxy(setTimer, {
    apply: (target, receiver, [callback, delay, ...params]) =>
      Reflect.apply(target, receiver, [callback, delay === 300_000 ? 1500 : delay, ...params]),
  });
  try {
    return await poll();
  } finally {
    globalThis.setTimeout = setTimer;
  }
}
const fetch = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('No external HTTP in synthetic proof'); }) as typeof fetch;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, ws: WebSocket | undefined;
const evidence: Record<string, unknown> = { mode, initial, humanBefore: before };
try {
 app = await createDaemonApp({config:getConfig({port:0,host:'127.0.0.1',dbPath:join(run,'data/daemon.db')}),verbose:false});
 await app.jobProcessor.stop(); assert.notEqual(app.server.port,8399);
 const db = app.db.getDatabase();
 const neo = 'neo:00000000-0000-4000-8000-00000000a773';
 if (mode === 'oversized') {
  const now = new Date().toISOString();
  db.prepare(
   'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(neo, 'Synthetic Neo', 'general', run, now, now, 'active', '{}', '{}');
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(neo);
 }
 const ext = app.extensionManager.getExtension('github') as GitHubEventExtension;
 ext.repo.upsertWatchedRepo({spaceId:'proof-space',owner:'synthetic',repo:'neo-read-proof',pollingEnabled:true});
 await new ExternalEventExtensionConfigStore(app.db.getDatabase()).setGlobalConfig('github',{source:'github',globallyEnabled:true,capabilities:{polling:true,rpcConfig:true}});
 ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
 await new Promise<void>((done,fail)=>{ws!.onopen=()=>done();ws!.onerror=()=>fail(new Error('RPC unavailable'));});
 const rpc = (method: string, data: Record<string, unknown>) => new Promise<unknown>((done,fail)=>{
  const id=crypto.randomUUID(), timer=setTimeout(()=>fail(new Error('poll RPC deadline')),30000);
  ws!.onmessage=event=>{const m=JSON.parse(String(event.data));if(m.id!==id&&m.requestId!==id)return;clearTimeout(timer);m.error?fail(new Error(JSON.stringify(m.error))):done(m.data);};
  ws!.send(JSON.stringify({id,type:'REQ',method,data,sessionId:'global',timestamp:new Date().toISOString(),version:'1.0.0'}));
 });
 const poll = () => rpc('space.github.pollOnce', {});
 const path = getNeoReadCheckoutPath('synthetic','neo-read-proof');
 if (mode === 'recovery') {
  const parent = dirname(path);
  const orphan = join(parent, '.neo-read-clone-orphan');
  const recent = join(parent, '.neo-read-clone-recent');
  const unrelated = join(parent, '.neo-read-clone-notes-keep');
  const link = join(parent, '.neo-read-clone-linked');
  const old = new Date(Date.now() - 31 * 60_000);
  mkdirSync(join(orphan, '.git', 'objects', 'pack'), { recursive: true });
  writeFileSync(join(orphan, '.git', 'objects', 'pack', 'tmp_pack_abandoned'), 'partial clone');
  mkdirSync(recent);
  mkdirSync(unrelated);
  symlinkSync(human, link, 'dir');
  for (const stale of [orphan, unrelated, link]) lutimesSync(stale, old, old);
  const trigger = join(run, 'stall-clone');
  writeFileSync(trigger, '');
  await withShortGitDeadline(poll);
  unlinkSync(trigger);
  const failed = ext.repo.getWatchedRepo('proof-space', 'synthetic', 'neo-read-proof');
  assert.match(failed?.pollCursor?.lastPartialPollError ?? '', /timed out after 300s/);
  const staging = readFileSync(join(run, 'clone-target'), 'utf8');
  evidence.failedClonePathsRemaining = Number(existsSync(path)) + Number(staging !== path && existsSync(staging));
  assert.equal(evidence.failedClonePathsRemaining, 0, 'Interrupted initial clone left a directory');
  evidence.orphanClonePathsRemaining = Number(existsSync(orphan));
  assert.equal(evidence.orphanClonePathsRemaining, 0, 'Poll left an aged abandoned clone');
  evidence.preservedCloneSiblings = [recent, unrelated, link].filter((sibling) => existsSync(sibling)).length;
  assert.equal(evidence.preservedCloneSiblings, 3);
 }
 evidence.firstPoll = await poll();
 const watched=ext.repo.getWatchedRepo('proof-space','synthetic','neo-read-proof');
 assert(watched?.lastPollAt && !watched.pollCursor?.lastPollError, JSON.stringify(watched));
 if (mode !== 'oversized') assert(!watched.pollCursor?.lastPartialPollError, JSON.stringify(watched));
 evidence.pollCursor=watched.pollCursor;
 evidence.checkoutPath = path; evidence.created = existsSync(join(path,'.git'));
 if(mode!=='before') {
  assert(evidence.created,'poll did not create Neo read checkout');
  assert.equal(git(path,'rev-parse','HEAD'),initial);
  assert.equal(git(path,'rev-parse','--abbrev-ref','HEAD'), 'HEAD');
 }
 writeFileSync(join(publisher,'answer.txt'),'version two\n');
 git(publisher,'add','answer.txt');git(publisher,'commit','-m','Advance actual default branch');git(publisher,'push','origin','main');
 const advanced = git(publisher,'rev-parse','HEAD'); assert.notEqual(advanced,initial);
 if (mode === 'recovery') {
  const trigger = join(run, 'interrupt-fetch');
  const pack = join(path, '.git', 'objects', 'pack');
  const stale = join(pack, 'tmp_pack_stale');
  const recent = join(pack, 'tmp_pack_recent');
  writeFileSync(stale, 'stale incomplete pack');
  writeFileSync(recent, 'recent incomplete pack');
  const old = new Date(Date.now() - 31 * 60_000);
  utimesSync(stale, old, old);
  let blob = '';
  for (let index = 0; index < 51; index++) {
   blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: path, encoding: 'utf8', input: `synthetic blob ${index}`,
   }).trim();
   execFileSync('git', ['pack-objects', join(pack, 'pack')], {
    cwd: path, encoding: 'utf8', input: `${blob}\n`,
   });
  }
  const packCount = () => readdirSync(pack).filter((name) => name.endsWith('.pack')).length;
  evidence.packsBefore = packCount();
  writeFileSync(trigger, '');
  await poll();
  unlinkSync(trigger);
  const failed = ext.repo.getWatchedRepo('proof-space', 'synthetic', 'neo-read-proof');
  assert.match(failed?.pollCursor?.lastPartialPollError ?? '', /Synthetic interrupted fetch/);
  assert.equal(git(path, 'rev-parse', 'HEAD'), initial);
  evidence.interruptedPackRemaining = Number(existsSync(join(pack, 'tmp_pack_interrupted')));
  assert.equal(evidence.interruptedPackRemaining, 0, 'Interrupted fetch left a temporary pack');
  evidence.stalePackRemaining = Number(existsSync(stale));
  evidence.recentPackRemaining = Number(existsSync(recent));
  assert.equal(evidence.stalePackRemaining, 0);
  assert.equal(evidence.recentPackRemaining, 1);
  evidence.packsAfter = packCount();
  assert(Number(evidence.packsBefore) > 50 && Number(evidence.packsAfter) < Number(evidence.packsBefore));
  assert.equal(git(path, 'cat-file', 'blob', blob), 'synthetic blob 50');
  const systemRoot = join(run, 'windows');
  mkdirSync(join(systemRoot, 'System32'), { recursive: true });
  writeFileSync(join(systemRoot, 'System32', 'taskkill.exe'), `#!${process.execPath}
const assert = require('node:assert/strict'), fs = require('node:fs');
const pid = fs.readFileSync(${JSON.stringify(join(run, 'fetch-parent'))}, 'utf8');
assert.deepEqual(process.argv.slice(2), ['/pid', pid, '/t', '/f']);
fs.writeFileSync(${JSON.stringify(join(run, 'taskkill-called'))}, '');
process.kill(Number(fs.readFileSync(${JSON.stringify(join(run, 'fetch-child'))}, 'utf8')), 'SIGKILL');
process.kill(Number(pid), 'SIGKILL');
`, { mode: 0o700 });
  const stall = join(run, 'stall-fetch');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  assert(platform);
  assert.equal(process.env.SystemRoot, undefined);
  for (const windows of [false, true]) {
   writeFileSync(stall, '');
   if (windows) {
    process.env.SystemRoot = systemRoot;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
   }
   try {
    await withShortGitDeadline(poll);
   } finally {
    Object.defineProperty(process, 'platform', platform);
    delete process.env.SystemRoot;
    unlinkSync(stall);
   }
   const timedOut = ext.repo.getWatchedRepo('proof-space', 'synthetic', 'neo-read-proof');
   assert.match(timedOut?.pollCursor?.lastPartialPollError ?? '', /timed out after 300s/);
   assert.equal(git(path, 'rev-parse', 'HEAD'), initial);
   const child = readFileSync(join(run, 'fetch-child'), 'utf8');
   assert.match(child, /^\d+$/);
   const state = execFileSync('ps', ['-o', 'stat=', '-p', `${child},${process.pid}`], { encoding: 'utf8' }).trim().split('\n');
   assert.equal(state.filter((status) => !status.trimStart().startsWith('Z')).length, 1);
   evidence.deadlinePackRemaining = Number(existsSync(join(pack, 'tmp_pack_deadline')));
   assert.equal(evidence.deadlinePackRemaining, 0);
  }
  evidence.fetchChildStopped = true;
  evidence.windowsTaskkillInvoked = existsSync(join(run, 'taskkill-called'));
  assert.equal(evidence.windowsTaskkillInvoked, true);
 }
 evidence.originAdvanced = advanced; evidence.secondPoll = await poll();
 evidence.humanAfter = snapshot(); assert.deepEqual(evidence.humanAfter,before);
 if(mode==='before') assert(!existsSync(path),'baseline unexpectedly has read checkout');
 else {
  assert.equal(git(path,'rev-parse','HEAD'),advanced);
  assert.equal(git(path,'rev-parse','origin/main'),advanced);
  assert.equal(readFileSync(join(path,'answer.txt'),'utf8'),'version two\n');
  assert.equal(git(path,'status','--porcelain'),'');
  evidence.readHead = advanced; evidence.content = readFileSync(join(path,'answer.txt'),'utf8');
 }
 if(mode!=='before') {
 const beforeRepeat = gitCalls().length;
 evidence.repeatedPoll = await poll();
 assert.equal(gitCalls().length, beforeRepeat, 'Unchanged head must skip Git operations');
 evidence.repeatedHeadGitCalls = gitCalls().length - beforeRepeat;
 if (mode === 'oversized') {
  const readHealth = async () => await rpc('space.github.health', { spaceId: 'proof-space', lightweight: true }) as {
   polling: { partialErrorRepoCount: number };
   repositories: { lastPartialPollError: string | null }[];
  };
  const queryNotes = db.prepare(
   `SELECT json_extract(payload, '$.message.message.content') AS text
      FROM job_queue WHERE queue = 'neo_notes' AND json_extract(payload, '$.to.sessionId') = ?`,
  );
  const readNotes = () => (queryNotes.all(neo) as { text: string }[]).filter(({ text }) =>
   text.includes('Read checkout uses')
  );
  const healthy = await readHealth();
  evidence.normalSizeWarning = healthy.repositories[0].lastPartialPollError;
  evidence.normalSizeAttentionNotes = readNotes().length;
  assert.equal(evidence.normalSizeWarning, null, 'A normal 6 GiB checkout should remain healthy');
  assert.equal(evidence.normalSizeAttentionNotes, 0);
  const now = Date.now;
  const inspectionInterval = 31 * 60_000;
  let elapsed = inspectionInterval;
  Date.now = () => now() + elapsed;
  try {
   allocatedGiB = 100;
   await poll();
   const oversized = await readHealth();
   assert.equal(oversized.polling.partialErrorRepoCount, 1);
   evidence.sizeWarning = oversized.repositories[0].lastPartialPollError;
   assert(oversized.repositories[0].lastPartialPollError?.includes('Read checkout uses 100.0 GiB'));
   assert.equal(readNotes().length, 1);

   await poll();
   assert.equal(readNotes().length, 1, 'A repeated poll should keep one note');

   elapsed += inspectionInterval;
   allocatedGiB = 101;
   await poll();
   const grown = await readHealth();
   evidence.updatedSizeWarning = grown.repositories[0].lastPartialPollError;
   assert(grown.repositories[0].lastPartialPollError?.includes('Read checkout uses 101.0 GiB'));
   evidence.sizeAttentionNotes = readNotes().length;
   assert.equal(evidence.sizeAttentionNotes, 1, 'Size changes should keep one note for the same warning');

   elapsed += inspectionInterval;
   allocatedGiB = 6;
   await poll();
   const recovered = await readHealth();
   assert.equal(recovered.polling.partialErrorRepoCount, 0);
   assert.equal(recovered.repositories[0].lastPartialPollError, null);

   elapsed += inspectionInterval;
   allocatedGiB = 100;
   await poll();
   const oversizedAgain = await readHealth();
   assert(oversizedAgain.repositories[0].lastPartialPollError?.includes('Read checkout uses 100.0 GiB'));
   evidence.recurringSizeAttentionNotes = readNotes().length;
   assert.equal(evidence.recurringSizeAttentionNotes, 2, 'A new threshold crossing should queue a new note');
  } finally {
   Date.now = now;
  }
 }
 renameSync(path, `${path}-safe`);
 symlinkSync(human, path, 'dir');
 writeFileSync(join(publisher, 'answer.txt'), 'version three\n');
 git(publisher, 'add', 'answer.txt'); git(publisher, 'commit', '-m', 'Advance before unsafe checkout'); git(publisher, 'push', 'origin', 'main');
 const beforeUnsafe = gitCalls().length;
 evidence.unsafePoll = await poll();
 const unsafe = ext.repo.getWatchedRepo('proof-space', 'synthetic', 'neo-read-proof');
 assert(unsafe?.pollCursor?.lastPartialPollError?.includes('standalone directory'), JSON.stringify(unsafe));
 assert.equal(gitCalls().length, beforeUnsafe, 'Unsafe checkout must be refused before Git operations');
 assert.deepEqual(snapshot(), before);
 evidence.unsafeCheckoutRefused = true;
 evidence.unsafeGitCalls = 0;
 }
 evidence.verified = true; console.log(JSON.stringify(evidence,null,2));
} finally {
 writeFileSync(join(run,'evidence','read-checkout.json'),JSON.stringify(evidence,null,2));
 ws?.close();await app?.cleanup();globalThis.fetch=fetch;restoreLstat?.();
 writeFileSync(join(run,'evidence','resources.json'),JSON.stringify({resourcesClosed:true}));
}
