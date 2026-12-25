process.env.HYPERNEO_SPACE ??= 'on';
import '../../../packages/daemon/tests/unit/helpers/register-space-schema.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test'); assert.equal(process.env.HOME, join(run, 'home')); assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data')); assert(!existsSync(join(run, 'data')));
for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'GITHUB_TOKEN']) assert.equal(process.env[key], undefined);
for (const name of ['home', 'workspace', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 }); process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { JobQueueProcessor } = await import('../../../packages/daemon/src/storage/job-queue-processor.ts');
const { ExternalEventExtensionManager } = await import('../../../packages/daemon/src/lib/external-events/extension-manager.ts');
const { ExternalEventExtensionConfigStore } = await import('../../../packages/daemon/src/lib/external-events/extension-config-store.ts');
const { Database } = await import('../../../packages/daemon/src/storage/sqlite-compat.ts');
const { GitHubEventExtension } = await import('../../../packages/daemon/src/lib/external-events/github/github-event-extension.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');
const name = 'github.space.enabled.write', source = 'github', spaceId = 'synthetic-github-wire';
const original = { startWatcher: GitHubEventExtension.prototype.start, setGlobal: ExternalEventExtensionConfigStore.prototype.setGlobalConfig, Worker: globalThis.Worker, start: JobQueueProcessor.prototype.start, register: ExternalEventExtensionManager.prototype.register, prepare: Database.prototype.prepare, fetch: globalThis.fetch };
const processors = new Set<InstanceType<typeof JobQueueProcessor>>();
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, transport: InstanceType<typeof WebSocketClientTransport> | undefined, manager: InstanceType<typeof ExternalEventExtensionManager> | undefined, main: InstanceType<typeof Database> | undefined, lock: InstanceType<typeof Database> | undefined;
let measuring = false, mainSqlAttempts = 0, commandPosts = 0, rejectNext = false, loseNext = false;
let timer: ReturnType<typeof setInterval> | undefined;
const metrics: { roundTripMs: number; requestBytes: number; replyBytes: number }[] = [];
const evidence: Record<string, unknown> = { publicMutationActivated: true };
const gitProto = GitHubEventExtension.prototype as unknown as { scheduleNextPollAfter(delay:number):void };
const originalSchedule = gitProto.scheduleNextPollAfter;
let github: InstanceType<typeof GitHubEventExtension> | undefined, rpcContext: import('../../../packages/daemon/src/lib/external-events/types.ts').ExternalEventExtensionContext | undefined;
let interval=60_000, lastAckTime:number|undefined, failCapability=false, publicCall=false;
let holdReceipt=false, deliverReceipt:(()=>void)|undefined, supersedingTimes:{source:unknown}|undefined;
const capturedTimes:number[]=[];
const callbacks: {kind:string;time:unknown;sourceEnabled:unknown}[]=[];
function observe(kind:string){if(!measuring||!publicCall)return;const a=main!.prepare('SELECT enabled,updated_at FROM space_github_source_settings WHERE space_id=?').get(spaceId)!;assert.equal(a.updated_at,supersedingTimes?.source??lastAckTime);callbacks.push({kind,time:lastAckTime,sourceEnabled:a.enabled});}
let watchedContext: unknown;
GitHubEventExtension.prototype.start=function(context){if(watchedContext!==context){watchedContext=context;rpcContext=context;const notify=context.onSourceConfigChanged;context.onSourceConfigChanged=(change)=>{if(change.source===source)observe(change.kind);notify(change);};}return original.startWatcher.call(this,context);};
ExternalEventExtensionConfigStore.prototype.setGlobalConfig=async function(key,config){if(key===source&&config.capabilities.polling&&measuring&&publicCall){observe('polling_capability');if(failCapability){failCapability=false;throw new Error('synthetic polling capability failure');}}return original.setGlobal.call(this,key,config);};
gitProto.scheduleNextPollAfter=function(delay){observe('schedule_poll');return originalSchedule.call(this,delay);};
Database.prototype.prepare = function (sql, ...rest) {
  const db = this, statement = Reflect.apply(original.prepare, this, [sql, ...rest]);
  if (!/INSERT INTO space_github_source_settings|UPDATE space_github_watched_repos SET enabled/i.test(sql)) return statement;
  return new Proxy(statement, { get(target, key) { const value = Reflect.get(target, key); if (typeof value !== 'function') return value; return (...args: unknown[]) => { if (measuring && db === main && key === 'run') { mainSqlAttempts++; throw new Error('Target GitHub SQL reached main'); } return Reflect.apply(value, target, args); }; } });
};
globalThis.Worker = function (url: string | URL, options?: WorkerOptions) {
  const worker = new original.Worker(url, options);
  if (String(url).endsWith('/db-gateway-worker.ts')) {
    const post = worker.postMessage.bind(worker), sent = new Map<number, { at: number; bytes: number; now:number }>(), lost = new Set<number>();
    let receive: ((event: MessageEvent) => void) | null = null;
    Object.defineProperty(worker, 'onmessage', { configurable: true, get: () => receive, set: (handler: typeof receive) => { receive = handler; } });
    worker.addEventListener('message', event => {
      const request = sent.get(event.data.id);
      if (request) { sent.delete(event.data.id); if (!event.data.error) metrics.push({ roundTripMs: performance.now() - request.at, requestBytes: request.bytes, replyBytes: Buffer.byteLength(JSON.stringify(event.data)) }); }
      if (lost.delete(event.data.id) && !event.data.error) { worker.dispatchEvent(new ErrorEvent('error', { message: 'synthetic committed GitHub Space command reply lost; outcome unknown', cancelable: true })); return; }
      if(request&&!event.data.error&&holdReceipt){holdReceipt=false;deliverReceipt=()=>{lastAckTime=request.now;receive?.call(worker,event);};return;}
      if(request&&!event.data.error)lastAckTime=request.now;
      receive?.call(worker, event);
    });
    worker.postMessage = ((message: { id: number; op?: string; lane?: string; args?: unknown }) => {
      if (message.op === name) {
        commandPosts++; assert.equal(message.lane, 'write');
        const payload = message.args as { method: string; args: unknown[] };
        assert.equal(payload.method, 'persist'); assert.equal(payload.args.length, 3); assert.equal(typeof payload.args[0], 'string'); assert.equal(typeof payload.args[1], 'boolean'); assert.equal(typeof payload.args[2], 'number'); assert.deepEqual(structuredClone(payload), payload);
        if (rejectNext) { rejectNext = false; queueMicrotask(() => worker.dispatchEvent(new ErrorEvent('error', { message: 'synthetic GitHub Space command admission rejected', cancelable: true }))); return; }
        capturedTimes.push(payload.args[2] as number);sent.set(message.id, { at: performance.now(), bytes: Buffer.byteLength(JSON.stringify(payload)),now:payload.args[2] as number }); if (loseNext) { loseNext = false; lost.add(message.id); }
      }
      post(message);
    }) as typeof worker.postMessage;
  }
  return worker;
} as unknown as typeof Worker;
globalThis.fetch = (() => { throw new Error('External HTTP refused by GitHub Space command fixture'); }) as typeof fetch;
try {
  JobQueueProcessor.prototype.start=function(){processors.add(this);return original.start.call(this);};ExternalEventExtensionManager.prototype.register=function(extension){manager=this;if(extension.sourceId===source){github=extension as InstanceType<typeof GitHubEventExtension>;const options=(github as unknown as {options:{getPollIntervalMs?:()=>number;autoReconcileWebhooks?:boolean}}).options;options.getPollIntervalMs=()=>interval;options.autoReconcileWebhooks=false;}return original.register.call(this,extension);};
  try{app=await createDaemonApp({config:{...getConfig({host:'127.0.0.1',port:0,dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});}finally{JobQueueProcessor.prototype.start=original.start;ExternalEventExtensionManager.prototype.register=original.register;}
  assert.notEqual(app.server.port,8399);await Promise.all([...processors].map(p=>p.stop()));main=app.db.getDatabase();await waitForSdkBodyCopy(main);assert(manager);assert(github);
  const at=Date.now();main.prepare('INSERT INTO spaces(id,slug,workspace_path,name,created_at,updated_at)VALUES(?,?,?,?,?,?)').run(spaceId,spaceId,join(run,'workspace'),'Synthetic wire',at,at);
  const store=new ExternalEventExtensionConfigStore(main);await store.setGlobalConfig(source,{source,globallyEnabled:false,capabilities:{rpcConfig:true,polling:false,webhooks:false}});
  const hub=new MessageHub({defaultSessionId:'global'});transport=new WebSocketClientTransport({createSocket: createLocalSocket, url:`ws://127.0.0.1:${app.server.port}/ws`,autoReconnect:false});hub.registerTransport(transport);await transport.initialize();await hub.request('externalEvents.extensions.setGlobalEnabled',{source,enabled:true});assert(rpcContext);
  for(const repo of ['repo-one','repo-two'])await hub.request('space.github.watchRepo',{spaceId,owner:'synthetic-owner',repo,enabled:false,pollingEnabled:false,webhookEnabled:false});
  main.prepare('INSERT INTO space_github_source_settings(space_id,enabled,created_at,updated_at,polling_intent,filter_current_user)VALUES(?,0,11,12,1,0)ON CONFLICT(space_id)DO UPDATE SET enabled=0,created_at=11,updated_at=12,polling_intent=1,filter_current_user=0').run(spaceId);main.prepare('UPDATE space_github_watched_repos SET polling_enabled=1 WHERE space_id=?').run(spaceId);
  const watched=(await hub.request<{repositories:Record<string,unknown>[]}>('space.github.listWatchedRepos',{spaceId})).repositories;
  const expected=(enabled:boolean,now:number)=>({spaceId,source,enabled,settings:{pollingIntent:true,filterCurrentUser:false,watchedRepos:watched.map(row=>{const value={...row,enabled,updatedAt:now} as Record<string,unknown>;delete value.spaceId;delete value.pollCursor;return value;})}});
  const listed=()=>hub.request<ReturnType<typeof expected>>('space.github.listConfig',{spaceId});const sourceRow=()=>main!.prepare('SELECT * FROM space_github_source_settings WHERE space_id=?').get(spaceId)!;
  const state=()=>({source:main!.prepare('SELECT * FROM space_github_source_settings ORDER BY space_id').all(),watched:main!.prepare('SELECT * FROM space_github_watched_repos ORDER BY id').all()});
  const resetPolling=async(value:number)=>{interval=value;await github!.stop();const config=await store.getGlobalConfig(source);await store.setGlobalConfig(source,{...config,capabilities:{...config.capabilities,polling:false}});await github!.start(rpcContext!);};
  await resetPolling(60_000);
  const enable=async(enabled:boolean,key=spaceId)=>{publicCall=true;try{return await hub.request(`space.github.${enabled?'enable':'disable'}`,{spaceId:key});}finally{publicCall=false;}};
  const guards=[{sql:'INSERT INTO space_github_source_settings(space_id,enabled,created_at,updated_at)VALUES(?,?,?,?)',args:[spaceId,1,41,41]},{sql:'UPDATE space_github_watched_repos SET enabled=?,updated_at=? WHERE space_id=?',args:[1,41,spaceId]}];const cached=guards.map(g=>main!.prepare(g.sql));measuring=true;for(const[i,g]of guards.entries()){assert.throws(()=>cached[i].run(...g.args as never[]),/Target GitHub SQL reached main/);assert.throws(()=>main!.prepare(g.sql).run(...g.args as never[]),/Target GitHub SQL reached main/);}assert.equal(mainSqlAttempts,4);mainSqlAttempts=0;evidence.mainGuardSelfCheckPassed=true;
  let previous=performance.now(),maxLoopLagMs=0;timer=setInterval(()=>{const now=performance.now();maxLoopLagMs=Math.max(maxLoopLagMs,now-previous-5);previous=now;},5);
  evidence.phase='first_public_rpc';console.log('phase: public GitHub enable RPC');const firstAt=performance.now();try{assert.deepEqual(await enable(true),{spaceId,source,enabled:true});}catch(error){evidence.firstRpcError=String(error);throw error;}evidence.firstRpcMs=performance.now()-firstAt;assert.equal(commandPosts,1);assert.deepEqual(await listed(),expected(true,capturedTimes.at(-1)!));assert.equal(sourceRow().created_at,11);assert.deepEqual(callbacks.map(c=>c.kind),['polling_capability','schedule_poll','space_enabled']);assert(callbacks.every(c=>c.sourceEnabled===1));assert.equal((await store.getGlobalConfig(source)).capabilities.polling,true);
  assert.deepEqual(await enable(false),{spaceId,source,enabled:false});assert.deepEqual(await listed(),expected(false,capturedTimes.at(-1)!));assert.equal(callbacks.at(-1)!.kind,'space_disabled');assert.equal(callbacks.at(-1)!.sourceEnabled,0);evidence.publicEnableDisableSnapshotAndLifecyclePreserved=true;
  await resetPolling(0);const beforeZero=callbacks.length;await enable(true);assert.equal((await store.getGlobalConfig(source)).capabilities.polling,false);assert.deepEqual(callbacks.slice(beforeZero).map(c=>c.kind),['space_enabled']);assert.deepEqual(await listed(),expected(true,capturedTimes.at(-1)!));evidence.zeroIntervalDoesNotRearmPolling=true;await enable(false);await resetPolling(60_000);
  evidence.phase='rollback';const beforeFailure=state(),beforeFailureCallbacks=callbacks.length;main.exec("CREATE TRIGGER reject_wire_watched AFTER UPDATE ON space_github_watched_repos BEGIN SELECT RAISE(ABORT,'synthetic watched rollback');END");await assert.rejects(enable(true),/synthetic watched rollback/);assert.deepEqual(state(),beforeFailure);assert.equal(callbacks.length,beforeFailureCallbacks);main.exec('DROP TRIGGER reject_wire_watched');evidence.writerRollbackPrecedesLifecycle=true;
  const beforeCapabilityFailure=callbacks.length,beforeCapabilityPosts=commandPosts;failCapability=true;await assert.rejects(enable(true),/synthetic polling capability failure/);assert.deepEqual(await listed(),expected(true,capturedTimes.at(-1)!));assert.equal(sourceRow().enabled,1);assert.deepEqual(callbacks.slice(beforeCapabilityFailure).map(c=>c.kind),['polling_capability']);assert.equal(commandPosts,beforeCapabilityPosts+1);assert.equal((await store.getGlobalConfig(source)).capabilities.polling,false);evidence.knownPostCommitCallbackFailureKeepsConsistentSnapshot=true;await enable(false);
  evidence.phase='held_writer';console.log('phase: public RPC waiting on held writer');main.exec('CREATE TABLE synthetic_wire_lock(value INTEGER);INSERT INTO synthetic_wire_lock VALUES(0)');lock=new Database(app.db.getDbPath());lock.exec('BEGIN IMMEDIATE');lock.prepare('UPDATE synthetic_wire_lock SET value=1').run();const beforeHeld=commandPosts,beforeHeldCallbacks=callbacks.length,oldSnapshot=await listed();let settled=false;const heldAt=performance.now();const pending=enable(true).finally(()=>{settled=true;});const deadline=performance.now()+4000;while(commandPosts===beforeHeld){assert(performance.now()<deadline);await new Promise(done=>setTimeout(done,5));}const heldTime=capturedTimes.at(-1)!;assert.equal(settled,false);assert.deepEqual(await listed(),oldSnapshot);assert.equal(callbacks.length,beforeHeldCallbacks);assert.equal((await store.getGlobalConfig(source)).capabilities.polling,false);const healthAt=performance.now();assert.equal((await hub.request<{status:string}>('system.health',{})).status,'ok');evidence.healthWhileWriterHeldMs=performance.now()-healthAt;await new Promise(done=>setTimeout(done,1200));assert.equal(settled,false);lock.exec('COMMIT');lock.close();lock=undefined;assert.deepEqual(await pending,{spaceId,source,enabled:true});assert.deepEqual(await listed(),expected(true,heldTime));assert.equal(sourceRow().updated_at,heldTime);assert.deepEqual(callbacks.slice(beforeHeldCallbacks).map(c=>c.kind),['polling_capability','schedule_poll','space_enabled']);evidence.deliberatelyHeldWriterMs=performance.now()-heldAt;evidence.lifecycleAndRpcReplyWaitForCommit=true;evidence.preAdmissionTimestampRetained=true;await enable(false);await resetPolling(60_000);
  evidence.phase='superseded_receipt';const globalBeforeRace=await store.getGlobalConfig(source);await store.setGlobalConfig(source,{...globalBeforeRace,capabilities:{...globalBeforeRace.capabilities,polling:true}});await github.start(rpcContext);
  const beforeRacePosts=commandPosts,beforeRaceCallbacks=callbacks.length;holdReceipt=true;const racing=enable(true);
  try{const deadline=performance.now()+4000;while(!deliverReceipt){assert(performance.now()<deadline);await new Promise(done=>setTimeout(done,5));}assert.equal(sourceRow().enabled,1);assert((await listed()).settings.watchedRepos.every(repo=>repo.pollingEnabled));measuring=false;assert.deepEqual(await hub.request('space.github.setPollingEnabled',{spaceId,enabled:false}),{spaceId,pollingEnabled:false});supersedingTimes={source:sourceRow().updated_at};}finally{measuring=true;deliverReceipt?.();deliverReceipt=undefined;await racing;}
  assert.equal((await store.getGlobalConfig(source)).capabilities.polling,false);assert((await listed()).settings.watchedRepos.every(repo=>!repo.pollingEnabled));assert.deepEqual(callbacks.slice(beforeRaceCallbacks).map(c=>c.kind),['space_enabled']);assert.equal(commandPosts,beforeRacePosts+1);supersedingTimes=undefined;evidence.supersededReceiptDoesNotReenableUnusedPolling=true;
  measuring=false;try{await hub.request('space.github.setPollingEnabled',{spaceId,enabled:true});}finally{measuring=true;}await enable(false);await resetPolling(60_000);
  evidence.phase='failure_fences';const beforeAdmission=state(),beforeRejectPosts=commandPosts,beforeRejectCallbacks=callbacks.length;rejectNext=true;await assert.rejects(enable(true),/admission rejected/);assert.deepEqual(state(),beforeAdmission);assert.equal(callbacks.length,beforeRejectCallbacks);assert.equal(commandPosts,beforeRejectPosts+1);evidence.admissionFailureHasNoFallbackLifecycleOrReplay=true;
  const beforeLossPosts=commandPosts,beforeLossCallbacks=callbacks.length;loseNext=true;await assert.rejects(enable(true),/outcome unknown/);assert.deepEqual(await listed(),expected(true,capturedTimes.at(-1)!));assert.equal(callbacks.length,beforeLossCallbacks);assert.equal((await store.getGlobalConfig(source)).capabilities.polling,false);await new Promise(done=>setTimeout(done,100));assert.equal(commandPosts,beforeLossPosts+1);assert.equal(callbacks.length,beforeLossCallbacks);evidence.actualCommittedReplyLossHasNoLifecycleOrReplay=true;
  const global=await store.getGlobalConfig(source);await store.setGlobalConfig(source,{...global,capabilities:{...global.capabilities,rpcConfig:false}});const beforeAuth=commandPosts,beforeAuthState=state();await assert.rejects(enable(false),/RPC configuration capability is disabled/);assert.equal(commandPosts,beforeAuth);assert.deepEqual(state(),beforeAuthState);evidence.authorizationPrecedesAdmission=true;
  assert.equal(mainSqlAttempts,0);assert(maxLoopLagMs<1000);evidence.maxLoopLagMs=maxLoopLagMs;evidence.commandPosts=commandPosts;evidence.callbacks=callbacks;evidence.rssBytes=process.memoryUsage().rss;evidence.walBytes=existsSync(`${app.db.getDbPath()}-wal`)?statSync(`${app.db.getDbPath()}-wal`).size:0;evidence.phase='complete';evidence.pass=true;
}finally{measuring=false;if(timer)clearInterval(timer);if(lock){try{lock.exec('ROLLBACK');}catch{}lock.close();}try{await transport?.close();await Promise.all([...processors].map(p=>p.stop()));await app?.cleanup();}finally{JobQueueProcessor.prototype.start=original.start;ExternalEventExtensionManager.prototype.register=original.register;GitHubEventExtension.prototype.start=original.startWatcher;ExternalEventExtensionConfigStore.prototype.setGlobalConfig=original.setGlobal;gitProto.scheduleNextPollAfter=originalSchedule;Database.prototype.prepare=original.prepare;globalThis.Worker=original.Worker;globalThis.fetch=original.fetch;evidence.mainSqlAttempts=mainSqlAttempts;evidence.metrics=metrics;writeFileSync(join(run,'evidence/github-space-enable-wiring.json'),JSON.stringify(evidence,null,2));}}
console.log('ok actual GitHub enable/disable RPC commits source and watched flags off main before lifecycle, preserves policy and never falls back/replays unknown writes');
