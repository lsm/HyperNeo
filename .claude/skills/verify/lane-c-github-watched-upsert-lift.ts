process.env.HYPERNEO_SPACE ??= 'on';
import '../../../packages/daemon/tests/unit/helpers/register-space-schema.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createWatchedTable, insertWatchedRow, mappedWatchedRow } from '../../../packages/daemon/tests/unit/helpers/github-watched-read-fixture.ts';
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
const original = { start: JobQueueProcessor.prototype.start, register: ExternalEventExtensionManager.prototype.register, prepare: Database.prototype.prepare, fetch: globalThis.fetch, Worker: globalThis.Worker };
const processors = new Set<InstanceType<typeof JobQueueProcessor>>();
let manager: InstanceType<typeof ExternalEventExtensionManager> | undefined;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: InstanceType<typeof WebSocketClientTransport> | undefined;
let main: InstanceType<typeof Database> | undefined;
let scratch: InstanceType<typeof Database> | undefined;
let measuring = false;
let nativeWrites = 0, mainWatchedWrites = 0;
globalThis.Worker = function(url: string | URL, options?: WorkerOptions) {
  const worker = new original.Worker(url, options), post = worker.postMessage.bind(worker);
  worker.postMessage = ((message: {op?: string; lane?: string}, transfer?: Transferable[]) => {
    if (message.op === 'github.watched.config.write') { assert.equal(message.lane, 'write'); nativeWrites++; }
    return post(message, transfer ?? []);
  }) as typeof worker.postMessage;
  return worker;
} as unknown as typeof Worker;
const evidence: Record<string, unknown> = { mainThreadMovementClaim: false, boundary: 'Original extraction contracts retained. Public watched mutations now use the native writer; receipt and committed rows replace main-only SQL probes. This is not whole-public/runtime closure.' };
const source = 'github', spaceId = 'synthetic-watched-insert';

globalThis.fetch = (() => { throw new Error('External HTTP refused by extension extraction fixture'); }) as typeof fetch;
try{
  JobQueueProcessor.prototype.start=function(){processors.add(this);return original.start.call(this);};ExternalEventExtensionManager.prototype.register=function(extension){manager=this;if(extension.sourceId==='github'){const options=(extension as unknown as {options:{getPollIntervalMs?:()=>number;autoReconcileWebhooks?:boolean}}).options;options.getPollIntervalMs=()=>60_000;options.autoReconcileWebhooks=false;}return original.register.call(this,extension);};
  try{app=await createDaemonApp({config:{...getConfig({host:'127.0.0.1',port:0,dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});}finally{JobQueueProcessor.prototype.start=original.start;ExternalEventExtensionManager.prototype.register=original.register;}
  assert.notEqual(app.server.port,8399);await Promise.all([...processors].map(p=>p.stop()));main=app.db.getDatabase();await waitForSdkBodyCopy(main);assert(manager);
  const at=Date.now();for(const id of [spaceId,'synthetic-watched-insert-peer'])main.prepare('INSERT INTO spaces(id,slug,workspace_path,name,created_at,updated_at)VALUES(?,?,?,?,?,?)').run(id,id,join(run,'workspace',id),'Synthetic watched INSERT',at,at);
  const store=new ExternalEventExtensionConfigStore(main);await store.setGlobalConfig(source,{source,globallyEnabled:false,capabilities:{rpcConfig:true,polling:false,webhooks:false}});
  const hub=new MessageHub({defaultSessionId:'global'});transport=new WebSocketClientTransport({createSocket: createLocalSocket, url:`ws://127.0.0.1:${app.server.port}/ws`,autoReconnect:false});hub.registerTransport(transport);await transport.initialize();await hub.request('externalEvents.extensions.setGlobalEnabled',{source,enabled:true});
  main.prepare('INSERT INTO space_github_source_settings(space_id,enabled,polling_intent,filter_current_user,created_at,updated_at)VALUES(?,0,0,1,11,12)').run(spaceId);const inserts:{id:string;spaceId:string;createdAt:number;row:Record<string,unknown>}[]=[];
  Database.prototype.prepare=function(sql,...rest){const db=this,statement=Reflect.apply(original.prepare,this,[sql,...rest]);if(!sql.startsWith('INSERT INTO space_github_watched_repos\n'))return statement;return new Proxy(statement,{get(target,key){const value=Reflect.get(target,key);if(typeof value!=='function')return value;return(...args:unknown[])=>{if(measuring&&db===main&&key==='run'){mainWatchedWrites++;throw new Error('Watched mutation reached main');}return Reflect.apply(value,target,args);};}});};
  measuring=true;const started=performance.now();let firstId='',createdAt=0;
  for(const [space,enabled,polling]of [[spaceId,undefined,false],[spaceId,true,false],['synthetic-watched-insert-peer',undefined,true]]as const){const reply=await hub.request<{watchedRepo:{id:string;owner:string;repo:string;createdAt:number;updatedAt:number;enabled:boolean;webhookEnabled:boolean;pollingEnabled:boolean;webhookSecret:unknown}}>('space.github.watchRepo',{spaceId:space,owner:'OwnerZ',repo:'repo-z',...(enabled===undefined?{}:{enabled}),pollingEnabled:polling,webhookEnabled:false});const w=reply.watchedRepo;
    const persisted = main.prepare('SELECT * FROM space_github_watched_repos WHERE id=?').get(w.id)!;
    assert.equal(persisted.updated_at, w.updatedAt);
    if (!inserts.some(row => row.id === w.id)) inserts.push({id:w.id,spaceId:space,createdAt:w.createdAt,row:{...persisted}});
    assert.equal(main.prepare('SELECT COUNT(*) AS count FROM space_github_watched_repos').get()!.count,inserts.length);
    assert.equal(typeof w.id,'string');assert(w.id.length>0);assert.equal(typeof w.createdAt,'number');assert(Number.isFinite(w.createdAt));assert.equal(w.owner,'OwnerZ');assert.equal(w.repo,'repo-z');assert.equal(w.enabled,space===spaceId?enabled===true:true);assert.equal(w.pollingEnabled,polling);assert.equal(w.webhookEnabled,false);assert.equal(w.webhookSecret,null);if(!firstId){firstId=w.id;createdAt=w.createdAt;assert.equal(inserts.length,1);}else if(space===spaceId){assert.equal(w.id,firstId);assert.equal(w.createdAt,createdAt);assert.equal(inserts.length,1);}else{assert.notEqual(w.id,firstId);assert.equal(inserts.length,2);}const bound=inserts.find(i=>i.id===w.id)!;assert.equal(bound.spaceId,space);assert.equal(bound.createdAt,w.createdAt);assert.equal(bound.row.created_at,w.createdAt);if(!polling)assert.equal(bound.row.updated_at,w.createdAt);else assert(Number(bound.row.updated_at)>=w.createdAt);assert.equal(bound.row.enabled,space===spaceId?0:1);const config=await hub.request<{enabled:boolean;settings:{watchedRepos:{id:string;enabled:boolean;pollingEnabled:boolean}[]}}>('space.github.listConfig',{spaceId:space});assert.equal(config.enabled,space!==spaceId);assert.equal(config.settings.watchedRepos.length,1);assert.equal(config.settings.watchedRepos[0].id,w.id);assert.equal(config.settings.watchedRepos[0].enabled,w.enabled);assert.equal(config.settings.watchedRepos[0].pollingEnabled,polling);}
  assert.equal(nativeWrites,3);assert.equal(mainWatchedWrites,0);const peer=inserts[1];const activated=main.prepare('SELECT poll_cursor FROM space_github_watched_repos WHERE id=?').get(peer.id)!;assert.equal(JSON.parse(String(activated.poll_cursor)).checkRunPollingEnabledAt,peer.createdAt);assert.equal(main.prepare('SELECT created_at FROM space_github_watched_repos WHERE id=?').get(firstId)!.created_at,createdAt);evidence.publicRpcMs=performance.now()-started;evidence.publicRpc={mainInserts:mainWatchedWrites,observedCreatedRows:inserts.length,nativeConfigWrites:nativeWrites,newInsertsObserved:true,callerUuidTimeFallbackAndCursorPreserved:true,existingUpdateAndSavedConfigPreserved:true};measuring=false;
  const helper=new URL('../../../packages/daemon/src/storage/repositories/github-watched-upsert-persist.ts',import.meta.url);assert(existsSync(helper),'Constructor-free GitHub watched UPSERT is unavailable');const {upsertGitHubWatchedRepo}=await import(helper.href);
  scratch=new Database(':memory:');createWatchedTable(scratch);const cursor={lastSeenAt:15,etags:{issues:'synthetic-etag'},checkRunHeadLastSeenAt:{old:3},checkRunHeadPendingLastSeenAt:{old:4},endpointLastSeenAt:{check_runs:5,issues:6},endpointPendingLastSeenAt:{check_runs:7,pulls:8}};insertWatchedRow(scratch,{enabled:0,polling_enabled:0,poll_cursor:JSON.stringify(cursor)});const identity={spaceId:'synthetic-space',owner:'ownerz',repo:'REPO-Z'};const startedAt=Date.now();const updated=upsertGitHubWatchedRepo(scratch,{...identity,enabled:true,pollingEnabled:true,webhookSecret:null});assert.equal(updated.id,'synthetic-one');assert.equal(updated.createdAt,17);assert.equal(updated.lastPollAt,14);assert.equal(updated.lastWebhookAt,13);assert.equal(updated.webhookSecret,'synthetic-webhook-only');assert(updated.updatedAt>=startedAt);assert(updated.pollCursor.checkRunPollingEnabledAt>=startedAt);assert.deepEqual(updated.pollCursor,{lastSeenAt:15,etags:{issues:'synthetic-etag'},checkRunPollingEnabledAt:updated.pollCursor.checkRunPollingEnabledAt,endpointLastSeenAt:{issues:6},endpointPendingLastSeenAt:{pulls:8}});const created=upsertGitHubWatchedRepo(scratch,{spaceId:'synthetic-new',owner:'OwnerB',repo:'repo-b',enabled:false,pollingEnabled:true});assert.match(created.id,/^[a-f0-9-]{36}$/i);assert.equal(created.enabled,false);assert.equal(created.pollingEnabled,true);assert.equal(created.pollCursor,null);assert.equal(created.createdAt,created.updatedAt);assert.equal(scratch.prepare("SELECT name FROM sqlite_master WHERE name='space_github_source_settings'").get(),null);const rows=()=>scratch!.prepare('SELECT * FROM space_github_watched_repos ORDER BY id').all().map(row=>({...row}));const before=rows();assert.throws(()=>scratch!.transaction(()=>{upsertGitHubWatchedRepo(scratch!,{spaceId:'synthetic-rollback',owner:'OwnerC',repo:'repo-c',enabled:true,pollingEnabled:true});throw new Error('synthetic caller rollback');})(),/synthetic caller rollback/);assert.deepEqual(rows(),before);scratch.exec("CREATE TRIGGER reject_upsert BEFORE UPDATE ON space_github_watched_repos BEGIN SELECT RAISE(ABORT,'synthetic UPSERT rejected');END");assert.throws(()=>upsertGitHubWatchedRepo(scratch!,{...identity,enabled:false}),/synthetic UPSERT rejected/);assert.deepEqual(rows(),before);scratch.exec('DROP TRIGGER reject_upsert');scratch.prepare('UPDATE space_github_watched_repos SET enabled=0,polling_enabled=0,poll_cursor=? WHERE id=?').run(JSON.stringify(cursor),'synthetic-one');scratch.exec("CREATE TRIGGER reject_cursor BEFORE UPDATE OF poll_cursor ON space_github_watched_repos BEGIN SELECT RAISE(ABORT,'synthetic cursor rejected');END");assert.throws(()=>upsertGitHubWatchedRepo(scratch!,{...identity,enabled:true,pollingEnabled:true}),/synthetic cursor rejected/);const partial=scratch.prepare('SELECT enabled,polling_enabled,poll_cursor FROM space_github_watched_repos WHERE id=?').get('synthetic-one')!;assert.equal(partial.enabled,1);assert.equal(partial.polling_enabled,1);assert.deepEqual(JSON.parse(String(partial.poll_cursor)),cursor);evidence.constructorFreeUpsertReceiptCursorFailureAndRollbackPreserved=true;
  assert.equal((await hub.request<{status:string}>('system.health',{})).status,'ok');evidence.pass=true;
}finally{measuring=false;scratch?.close();try{await transport?.close();await Promise.all([...processors].map(p=>p.stop()));await app?.cleanup();}finally{JobQueueProcessor.prototype.start=original.start;ExternalEventExtensionManager.prototype.register=original.register;Database.prototype.prepare=original.prepare;globalThis.fetch=original.fetch;globalThis.Worker=original.Worker;writeFileSync(join(run,'evidence/github-watched-upsert-lift.json'),JSON.stringify(evidence,null,2));}}
console.log('ok real watch RPC and constructor-free UPSERT preserve receipts, fallback, activation cursor, failure and caller rollback');
