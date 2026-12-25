process.env.HYPERNEO_SPACE ??= 'on';
import '../../../packages/daemon/tests/unit/helpers/register-space-schema.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createWatchedTable, insertWatchedRow } from '../../../packages/daemon/tests/unit/helpers/github-watched-read-fixture.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'GITHUB_TOKEN']) assert.equal(process.env[key], undefined);
for (const name of ['home', 'workspace', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { JobQueueProcessor } = await import('../../../packages/daemon/src/storage/job-queue-processor.ts');
const { ExternalEventExtensionManager } = await import('../../../packages/daemon/src/lib/external-events/extension-manager.ts');
const { ExternalEventExtensionConfigStore } = await import('../../../packages/daemon/src/lib/external-events/extension-config-store.ts');
const { Database } = await import('../../../packages/daemon/src/storage/sqlite-compat.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');
const original = { start: JobQueueProcessor.prototype.start, register: ExternalEventExtensionManager.prototype.register, prepare: Database.prototype.prepare, fetch: globalThis.fetch };
const processors = new Set<InstanceType<typeof JobQueueProcessor>>();
let manager: InstanceType<typeof ExternalEventExtensionManager> | undefined;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: InstanceType<typeof WebSocketClientTransport> | undefined;
let main: InstanceType<typeof Database> | undefined;
let scratch: InstanceType<typeof Database> | undefined;
let measuring = false;
const bindings: unknown[][] = [];
const evidence: Record<string, unknown> = { mainThreadMovementClaim: false, boundary: 'Native cursor UPDATE helper contract plus activated public polling RPC; cursor writes must stay off main, remaining callback reads are outside this proof' };
const source = 'github', spaceId = 'synthetic-cursor-persist';

globalThis.fetch = (() => { throw new Error('External HTTP refused by extension extraction fixture'); }) as typeof fetch;
try{
  JobQueueProcessor.prototype.start=function(){processors.add(this);return original.start.call(this);};ExternalEventExtensionManager.prototype.register=function(extension){manager=this;if(extension.sourceId==='github'){const options=(extension as unknown as {options:{getPollIntervalMs?:()=>number;autoReconcileWebhooks?:boolean}}).options;options.getPollIntervalMs=()=>60_000;options.autoReconcileWebhooks=false;}return original.register.call(this,extension);};
  try{app=await createDaemonApp({config:{...getConfig({host:'127.0.0.1',port:0,dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});}finally{JobQueueProcessor.prototype.start=original.start;ExternalEventExtensionManager.prototype.register=original.register;}
  assert.notEqual(app.server.port,8399);await Promise.all([...processors].map(p=>p.stop()));main=app.db.getDatabase();await waitForSdkBodyCopy(main);assert(manager);
  const at=Date.now();for(const id of [spaceId,'synthetic-cursor-persist-peer'])main.prepare('INSERT INTO spaces(id,slug,workspace_path,name,created_at,updated_at)VALUES(?,?,?,?,?,?)').run(id,id,join(run,'workspace',id),'Synthetic cursor persistence',at,at);
  const store=new ExternalEventExtensionConfigStore(main);await store.setGlobalConfig(source,{source,globallyEnabled:false,capabilities:{rpcConfig:true,polling:false,webhooks:false}});
  const hub=new MessageHub({defaultSessionId:'global'});transport=new WebSocketClientTransport({createSocket: createLocalSocket, url:`ws://127.0.0.1:${app.server.port}/ws`,autoReconnect:false});hub.registerTransport(transport);await transport.initialize();await hub.request('externalEvents.extensions.setGlobalEnabled',{source,enabled:true});
  const targetId='synthetic-cursor-target';const initialCursor={lastSeenAt:15,etags:{issues:'synthetic-etag'},checkRunPollingEnabledAt:1,checkRunHeadLastSeenAt:{'7':21},checkRunHeadPendingLastSeenAt:{'7':22},endpointLastSeenAt:{check_runs:23,issues:24},endpointPendingLastSeenAt:{check_runs:25,pulls:26}};
  insertWatchedRow(main,{id:targetId,space_id:spaceId,polling_enabled:0,webhook_enabled:0,webhook_secret:null,webhook_auto_registered:0,webhook_remote_id:null,webhook_url:null,poll_cursor:JSON.stringify(initialCursor)});insertWatchedRow(main,{id:'synthetic-cursor-peer',space_id:'synthetic-cursor-persist-peer',polling_enabled:0,webhook_enabled:0,webhook_secret:null,webhook_auto_registered:0});const peerBefore={...main.prepare('SELECT * FROM space_github_watched_repos WHERE id=?').get('synthetic-cursor-peer')!};
  Database.prototype.prepare=function(sql,...rest){const db=this,statement=Reflect.apply(original.prepare,this,[sql,...rest]);if(!sql.startsWith('UPDATE space_github_watched_repos SET poll_cursor = ?'))return statement;return new Proxy(statement,{get(target,key){const value=Reflect.get(target,key);if(typeof value!=='function')return value;return(...args:unknown[])=>{if(measuring&&db===main&&key==='run'){bindings.push(args);assert.fail('Polling cursor write reached main');}return Reflect.apply(value,target,args);};}});};
  measuring=true;const started=performance.now();assert.deepEqual(await hub.request('space.github.setPollingEnabled',{spaceId,enabled:true}),{spaceId,pollingEnabled:true});assert.equal(bindings.length,0);const stored=main.prepare('SELECT * FROM space_github_watched_repos WHERE id=?').get(targetId)!;const parsed=JSON.parse(String(stored.poll_cursor));assert.equal(typeof parsed.checkRunPollingEnabledAt,'number');assert(parsed.checkRunPollingEnabledAt>1);const expected={lastSeenAt:15,etags:{issues:'synthetic-etag'},checkRunPollingEnabledAt:parsed.checkRunPollingEnabledAt,endpointLastSeenAt:{issues:24},endpointPendingLastSeenAt:{pulls:26}};assert.deepEqual(parsed,expected);assert(Number(stored.updated_at)>=parsed.checkRunPollingEnabledAt);assert.equal(stored.created_at,17);assert.equal(stored.last_poll_at,14);assert.equal(stored.polling_enabled,1);assert.deepEqual({...main.prepare('SELECT * FROM space_github_watched_repos WHERE id=?').get('synthetic-cursor-peer')!},peerBefore);const config=await hub.request<{settings:{pollingIntent:boolean;watchedRepos:{id:string;pollingEnabled:boolean;updatedAt:number}[]}}>('space.github.listConfig',{spaceId});assert.equal(config.settings.pollingIntent,true);assert.equal(config.settings.watchedRepos.length,1);assert.equal(config.settings.watchedRepos[0].id,targetId);assert.equal(config.settings.watchedRepos[0].pollingEnabled,true);assert.equal(config.settings.watchedRepos[0].updatedAt,stored.updated_at);assert.deepEqual(await hub.request('space.github.setPollingEnabled',{spaceId,enabled:false}),{spaceId,pollingEnabled:false});assert.equal(bindings.length,0);assert.equal(main.prepare('SELECT poll_cursor FROM space_github_watched_repos WHERE id=?').get(targetId)!.poll_cursor,stored.poll_cursor);evidence.publicRpcMs=performance.now()-started;evidence.publicRpc={mainCursorUpdates:bindings.length,cursorResetAndUnrelatedFieldsPreserved:true,disableDoesNotRewriteCursor:true,savedProjectionMatchesCommit:true,cursor:parsed};measuring=false;
  const helper=new URL('../../../packages/daemon/src/storage/repositories/github-cursor-persist.ts',import.meta.url);assert(existsSync(helper),'Constructor-free GitHub cursor persistence is unavailable');const {persistGitHubPollCursorJson}=await import(helper.href);
  scratch=new Database(':memory:');createWatchedTable(scratch);insertWatchedRow(scratch);const before={...scratch.prepare('SELECT * FROM space_github_watched_repos').get()!};let serialized=0,clockReads=0;const originalClock=Date.now;try{Date.now=()=>{clockReads++;assert.equal(serialized,1);return 41;};const custom={toJSON(){serialized++;return{lastSeenAt:51};}};assert.equal(persistGitHubPollCursorJson(scratch,'synthetic-one',custom),undefined);}finally{Date.now=originalClock;}assert.equal(serialized,1);assert.equal(clockReads,1);const after={...scratch.prepare('SELECT * FROM space_github_watched_repos').get()!};assert.deepEqual(after,{...before,poll_cursor:'{"lastSeenAt":51}',updated_at:41});assert.throws(()=>scratch!.transaction(()=>{persistGitHubPollCursorJson(scratch!,'synthetic-one',{lastSeenAt:99});throw new Error('synthetic rollback');})(),/synthetic rollback/);assert.deepEqual({...scratch.prepare('SELECT * FROM space_github_watched_repos').get()!},after);const invalid={toJSON(){throw new Error('synthetic serialization rejected');}};assert.throws(()=>persistGitHubPollCursorJson(scratch!,'synthetic-one',invalid),/synthetic serialization rejected/);assert.deepEqual({...scratch.prepare('SELECT * FROM space_github_watched_repos').get()!},after);assert.equal(scratch.prepare("SELECT name FROM sqlite_master WHERE name='space_github_source_settings'").get(),null);evidence.serializationClockFailureAndCallerRollbackPreserved=true;
  assert.equal((await hub.request<{status:string}>('system.health',{})).status,'ok');evidence.pass=true;
}finally{measuring=false;scratch?.close();try{await transport?.close();await Promise.all([...processors].map(p=>p.stop()));await app?.cleanup();}finally{JobQueueProcessor.prototype.start=original.start;ExternalEventExtensionManager.prototype.register=original.register;Database.prototype.prepare=original.prepare;globalThis.fetch=original.fetch;writeFileSync(join(run,'evidence/github-cursor-persist-extract.json'),JSON.stringify(evidence,null,2));}}
console.log('ok real polling RPC preserves cursor reset and saved projection; native cursor persistence retains serialization/clock order and rollback');
