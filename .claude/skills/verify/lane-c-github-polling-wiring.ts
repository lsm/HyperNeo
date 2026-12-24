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
const { listGitHubWatchedRepos } = await import('../../../packages/daemon/src/storage/repositories/github-watched-repos-read.ts');
const { projectGitHubWatchedRepo } = await import('../../../packages/daemon/src/lib/external-events/github/github-watched-projection.ts');
const { GitHubEventExtension } = await import('../../../packages/daemon/src/lib/external-events/github/github-event-extension.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');
const name = 'github.space.polling.write', source = 'github', spaceId = 'synthetic-github-polling-wiring';
const original = { startWatcher: GitHubEventExtension.prototype.start, Worker: globalThis.Worker, start: JobQueueProcessor.prototype.start, register: ExternalEventExtensionManager.prototype.register, prepare: Database.prototype.prepare, fetch: globalThis.fetch };
const processors = new Set<InstanceType<typeof JobQueueProcessor>>();
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, transport: InstanceType<typeof WebSocketClientTransport> | undefined, manager: InstanceType<typeof ExternalEventExtensionManager> | undefined, main: InstanceType<typeof Database> | undefined, lock: InstanceType<typeof Database> | undefined;
let measuring = false, mainSqlAttempts = 0, commandPosts = 0, rejectNext = false, loseNext = false;
let timer: ReturnType<typeof setInterval> | undefined;
const metrics: { roundTripMs: number; requestBytes: number; replyBytes: number }[] = [];
let holdReceipt=false,deliverReceipt:(()=>void)|undefined,failNotify=false,intervalMs=60_000;
const notices:{intent:unknown;time:unknown}[]=[];
const evidence: Record<string, unknown> = { publicMutationActivated: true };
Database.prototype.prepare = function (sql, ...rest) {
  const db = this, statement = Reflect.apply(original.prepare, this, [sql, ...rest]);
  if (!/(?:INSERT INTO|UPDATE)\s+(?:space_github_source_settings|space_github_watched_repos)\b/i.test(sql)) return statement;
  return new Proxy(statement, { get(target, key) { const value = Reflect.get(target, key); if (typeof value !== 'function') return value; return (...args: unknown[]) => { if (measuring && db === main && key === 'run') { mainSqlAttempts++; throw new Error('Target GitHub SQL reached main'); } return Reflect.apply(value, target, args); }; } });
};
globalThis.Worker = function (url: string | URL, options?: WorkerOptions) {
  const worker = new original.Worker(url, options);
  if (String(url).endsWith('/db-gateway-worker.ts')) {
    const post = worker.postMessage.bind(worker), sent = new Map<number, { at: number; bytes: number }>(), lost = new Set<number>();
    let receive: ((event: MessageEvent) => void) | null = null;
    Object.defineProperty(worker, 'onmessage', { configurable: true, get: () => receive, set: (handler: typeof receive) => { receive = handler; } });
    worker.addEventListener('message', event => {
      const request = sent.get(event.data.id);
      if (request) { sent.delete(event.data.id); if (!event.data.error) metrics.push({ roundTripMs: performance.now() - request.at, requestBytes: request.bytes, replyBytes: Buffer.byteLength(JSON.stringify(event.data)) }); }
      if (lost.delete(event.data.id) && !event.data.error) { worker.dispatchEvent(new ErrorEvent('error', { message: 'synthetic committed GitHub Space command reply lost; outcome unknown', cancelable: true })); return; }
      if(request&&!event.data.error&&holdReceipt){holdReceipt=false;deliverReceipt=()=>receive?.call(worker,event);return;}
      receive?.call(worker, event);
    });
    worker.postMessage = ((message: { id: number; op?: string; lane?: string; args?: unknown }) => {
      if (message.op === name) {
        commandPosts++; assert.equal(message.lane, 'write');
        const payload = message.args as {spaceId:string;enabled:boolean};assert.deepEqual(Object.keys(payload).sort(),['enabled','spaceId']);assert.equal(typeof payload.spaceId,'string');assert.equal(typeof payload.enabled,'boolean');assert.deepEqual(structuredClone(payload),payload);
        if (rejectNext) { rejectNext = false; queueMicrotask(() => worker.dispatchEvent(new ErrorEvent('error', { message: 'synthetic GitHub Space command admission rejected', cancelable: true }))); return; }
        sent.set(message.id, { at: performance.now(), bytes: Buffer.byteLength(JSON.stringify(payload)) }); if (loseNext) { loseNext = false; lost.add(message.id); }
      }
      post(message);
    }) as typeof worker.postMessage;
  }
  return worker;
} as unknown as typeof Worker;
globalThis.fetch = (() => { throw new Error('External HTTP refused by GitHub Space command fixture'); }) as typeof fetch;
let watchedContext: unknown;
GitHubEventExtension.prototype.start=function(context){if(watchedContext!==context){watchedContext=context;const notify=context.onSourceConfigChanged;context.onSourceConfigChanged=(change)=>{if(measuring&&change.source===source&&change.spaceId===spaceId){const a=main!.prepare('SELECT polling_intent,updated_at FROM space_github_source_settings WHERE space_id=?').get(spaceId)!;notices.push({intent:a.polling_intent,time:a.updated_at});if(failNotify){failNotify=false;throw new Error('synthetic notification failure');}}notify(change);};}return original.startWatcher.call(this,context);};
try {
  JobQueueProcessor.prototype.start=function(){processors.add(this);return original.start.call(this);};ExternalEventExtensionManager.prototype.register=function(extension){manager=this;if(extension.sourceId==='github'){const options=(extension as unknown as {options:{getPollIntervalMs?:()=>number;autoReconcileWebhooks?:boolean}}).options;options.getPollIntervalMs=()=>intervalMs;options.autoReconcileWebhooks=false;}return original.register.call(this,extension);};
  try{app=await createDaemonApp({config:{...getConfig({host:'127.0.0.1',port:0,dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});}finally{JobQueueProcessor.prototype.start=original.start;ExternalEventExtensionManager.prototype.register=original.register;}
  assert.notEqual(app.server.port,8399);await Promise.all([...processors].map(p=>p.stop()));main=app.db.getDatabase();await waitForSdkBodyCopy(main);assert(manager);
  const at=Date.now();for(const[id,slug]of [[spaceId,'synthetic-github-polling-wiring'],['synthetic-other-space','synthetic-other-space']]){mkdirSync(join(run,'workspace',slug),{recursive:true});main.prepare('INSERT INTO spaces(id,slug,workspace_path,name,created_at,updated_at)VALUES(?,?,?,?,?,?)').run(id,slug,join(run,'workspace',slug),slug,at,at);}
  const store=new ExternalEventExtensionConfigStore(main);await store.setGlobalConfig(source,{source,globallyEnabled:false,capabilities:{rpcConfig:true,polling:false,webhooks:false}});
  const hub=new MessageHub({defaultSessionId:'global'});transport=new WebSocketClientTransport({url:`ws://127.0.0.1:${app.server.port}/ws`,autoReconnect:false,createSocket:url=>createLocalSocket(url,join(run,'data/local-rpc.credential'))});hub.registerTransport(transport);await transport.initialize();assert.deepEqual(await hub.request('externalEvents.extensions.setGlobalEnabled',{source,enabled:true}),{source,globallyEnabled:true});
  for(const repo of ['repo-one','repo-two','repo-disabled'])await hub.request('space.github.watchRepo',{spaceId,owner:'synthetic-owner',repo,enabled:true,pollingEnabled:false,webhookEnabled:false});
  main.prepare('INSERT INTO space_github_source_settings(space_id,enabled,created_at,updated_at,polling_intent,filter_current_user)VALUES(?,0,11,12,0,0)ON CONFLICT(space_id)DO UPDATE SET enabled=0,created_at=11,updated_at=12,polling_intent=0,filter_current_user=0').run(spaceId);
  main.prepare('INSERT INTO space_github_source_settings(space_id,enabled,created_at,updated_at,polling_intent,filter_current_user)VALUES(?,1,21,22,0,1)').run('synthetic-other-space');
  main.prepare('INSERT INTO space_github_watched_repos(id,space_id,owner,repo,enabled,webhook_enabled,polling_enabled,created_at,updated_at)VALUES(?,?,?,?,1,0,1,21,22)').run('synthetic-other-watch','synthetic-other-space','synthetic-other-owner','repo');
  const cursor={lastSeenAt:15,etags:{issues:'synthetic-etag'},checkRunHeadLastSeenAt:{old:3},checkRunHeadPendingLastSeenAt:{old:4},endpointLastSeenAt:{check_runs:5,issues:6},endpointPendingLastSeenAt:{check_runs:7,pulls:8}};
  main.prepare("UPDATE space_github_watched_repos SET webhook_enabled=1,webhook_secret=? WHERE space_id=? AND repo='repo-two'").run('synthetic-webhook-only',spaceId);main.prepare("UPDATE space_github_watched_repos SET enabled=0 WHERE space_id=? AND repo='repo-disabled'").run(spaceId);main.prepare("UPDATE space_github_watched_repos SET poll_cursor=? WHERE space_id=? AND repo='repo-one'").run(JSON.stringify(cursor),spaceId);
  const watched=listGitHubWatchedRepos(main,spaceId);
  const expected=(enabled:boolean)=>({spaceId,source,enabled:false,settings:{pollingIntent:enabled,filterCurrentUser:false,watchedRepos:listGitHubWatchedRepos(main!,spaceId).map(projectGitHubWatchedRepo)}});
  const listed=()=>hub.request<ReturnType<typeof expected>>('space.github.listConfig',{spaceId});
  const sourceRow=()=>main!.prepare('SELECT * FROM space_github_source_settings WHERE space_id=?').get(spaceId)!;
  const state=()=>({source:main!.prepare('SELECT * FROM space_github_source_settings ORDER BY space_id').all(),watched:main!.prepare('SELECT * FROM space_github_watched_repos ORDER BY id').all()});
  const otherBefore={source:main.prepare("SELECT * FROM space_github_source_settings WHERE space_id='synthetic-other-space'").get(),watched:main.prepare("SELECT * FROM space_github_watched_repos WHERE space_id='synthetic-other-space'").all()};
  const persist=(enabled=true,key=spaceId)=>hub.request<{spaceId:string;pollingEnabled:boolean}>('space.github.setPollingEnabled',{spaceId:key,enabled});
  const guards=[{sql:'INSERT INTO space_github_source_settings(space_id,enabled,created_at,updated_at)VALUES(?,?,?,?)',args:[spaceId,1,41,41]},{sql:'UPDATE space_github_watched_repos SET enabled=?,updated_at=? WHERE space_id=?',args:[1,41,spaceId]}];
  const cached=guards.map(g=>main!.prepare(g.sql));measuring=true;for(const[i,g]of guards.entries()){assert.throws(()=>cached[i].run(...g.args as never[]),/Target GitHub SQL reached main/);assert.throws(()=>main!.prepare(g.sql).run(...g.args as never[]),/Target GitHub SQL reached main/);}assert.equal(mainSqlAttempts,4);mainSqlAttempts=0;evidence.mainGuardSelfCheckPassed=true;
  let previous=performance.now(),maxLoopLagMs=0;timer=setInterval(()=>{const now=performance.now();maxLoopLagMs=Math.max(maxLoopLagMs,now-previous-5);previous=now;},5);
  evidence.phase='first_public_rpc';console.log('phase: first public GitHub polling RPC');const firstAt=performance.now();let first;try{first=await persist();}catch(error){evidence.commandFailure=String(error);throw error;}evidence.firstCommandMs=performance.now()-firstAt;
  assert.deepEqual(first,{spaceId,pollingEnabled:true});assert.deepEqual(await listed(),expected(true));assert.equal(notices.length,1);assert.equal(sourceRow().created_at,11);assert.equal(sourceRow().polling_intent,1);assert.equal(sourceRow().filter_current_user,0);const afterFirst=listGitHubWatchedRepos(main,spaceId),normal=afterFirst.find(r=>r.repo==='repo-one')!,hook=afterFirst.find(r=>r.repo==='repo-two')!,inactive=afterFirst.find(r=>r.repo==='repo-disabled')!;assert.equal(normal.pollingEnabled,true);assert.equal(inactive.pollingEnabled,true);assert.equal(inactive.enabled,false);assert.deepEqual(hook,watched.find(r=>r.repo==='repo-two'));assert.deepEqual(normal.pollCursor,{lastSeenAt:15,etags:{issues:'synthetic-etag'},checkRunPollingEnabledAt:normal.pollCursor!.checkRunPollingEnabledAt,endpointLastSeenAt:{issues:6},endpointPendingLastSeenAt:{pulls:8}});assert.equal(typeof normal.pollCursor!.checkRunPollingEnabledAt,'number');assert(!JSON.stringify(await listed()).includes('synthetic-webhook-only'));assert(!JSON.stringify(await listed()).includes('synthetic-etag'));evidence.commitVisibleThroughPublicRpc=true;evidence.eligibleFlagsWebhookSkipAndCursorPreserved=true;
  const disabled=await persist(false);assert.deepEqual(disabled,{spaceId,pollingEnabled:false});const disabledSnapshot=await listed();assert.deepEqual(disabledSnapshot,expected(false));assert(listGitHubWatchedRepos(main,spaceId).every(r=>!r.pollingEnabled));assert.equal(sourceRow().created_at,11);evidence.creationTimePreserved=true;
  assert.deepEqual({source:main.prepare("SELECT * FROM space_github_source_settings WHERE space_id='synthetic-other-space'").get(),watched:main.prepare("SELECT * FROM space_github_watched_repos WHERE space_id='synthetic-other-space'").all()},otherBefore);evidence.otherSpaceAndConstructorBackfillUntouched=true;
  evidence.phase='rollback';const beforeFailure=state(),beforeFailureNotices=notices.length;main.exec("CREATE TRIGGER reject_synthetic_intent AFTER UPDATE ON space_github_source_settings WHEN NEW.space_id='synthetic-github-polling-wiring' BEGIN SELECT RAISE(ABORT,'synthetic intent rollback');END");await assert.rejects(persist(true),/synthetic intent rollback/);assert.deepEqual(state(),beforeFailure);assert.equal(notices.length,beforeFailureNotices);main.exec('DROP TRIGGER reject_synthetic_intent');evidence.intentFailureRollsBackFlags=true;
  main.exec("CREATE TRIGGER reject_synthetic_cursor BEFORE UPDATE OF poll_cursor ON space_github_watched_repos WHEN NEW.repo='repo-one' BEGIN SELECT RAISE(ABORT,'synthetic cursor rollback');END");await assert.rejects(persist(true),/synthetic cursor rollback/);assert.deepEqual(state(),beforeFailure);main.exec('DROP TRIGGER reject_synthetic_cursor');evidence.cursorWriteFailureRollsBackEarlierFlagWrite=true;
  measuring=false;main.prepare('UPDATE space_github_watched_repos SET poll_cursor=? WHERE id=?').run('{broken',normal.id);measuring=true;const beforeCursorFailure=state();await assert.rejects(persist(true),/JSON|Unexpected|Expected/i);assert.deepEqual(state(),beforeCursorFailure);measuring=false;main.prepare('UPDATE space_github_watched_repos SET poll_cursor=? WHERE id=?').run(JSON.stringify(cursor),normal.id);measuring=true;evidence.malformedCursorLeavesNoPartialState=true;
  const beforeInvalid=state();await assert.rejects(persist(true,' synthetic-invalid'),/Space id must be non-empty/);assert.deepEqual(state(),beforeInvalid);evidence.invalidIdLeavesNoPartialState=true;
  evidence.phase='held_writer';console.log('phase: held writer and public reader responsiveness');main.exec('CREATE TABLE synthetic_github_lock(value INTEGER);INSERT INTO synthetic_github_lock VALUES(0)');lock=new Database(app.db.getDbPath());lock.exec('BEGIN IMMEDIATE');lock.prepare('UPDATE synthetic_github_lock SET value=1').run();const beforeHeld=commandPosts,beforeHeldNotices=notices.length;let settled=false;const heldAt=performance.now();const pending=persist(true).finally(()=>{settled=true;});const deadline=performance.now()+4000;while(commandPosts===beforeHeld){assert(performance.now()<deadline);await new Promise(done=>setTimeout(done,5));}assert.equal(settled,false);assert.deepEqual(await listed(),disabledSnapshot);assert.equal(notices.length,beforeHeldNotices);const healthAt=performance.now();assert.equal((await hub.request<{status:string}>('system.health',{})).status,'ok');evidence.healthWhileWriterHeldMs=performance.now()-healthAt;await new Promise(done=>setTimeout(done,1200));assert.equal(settled,false);lock.exec('COMMIT');lock.close();lock=undefined;assert.deepEqual(await pending,{spaceId,pollingEnabled:true});assert.equal(notices.length,beforeHeldNotices+1);assert.deepEqual(await listed(),expected(true));evidence.deliberatelyHeldWriterMs=performance.now()-heldAt;evidence.ackWaitsForAtomicCommit=true;
  evidence.phase='notification_failure';const beforeNotifyPosts=commandPosts,beforeNotifyNotices=notices.length;failNotify=true;await assert.rejects(persist(false),/synthetic notification failure/);assert.deepEqual(await listed(),expected(false));assert.equal(commandPosts,beforeNotifyPosts+1);assert.equal(notices.length,beforeNotifyNotices+1);evidence.knownNotificationFailureKeepsCommitWithoutReplay=true;
  evidence.phase='reordered_receipts';const beforeRace=commandPosts,beforeRaceNotices=notices.length;holdReceipt=true;const earlier=persist(true);try{const deadline=performance.now()+4000;while(!deliverReceipt){assert(performance.now()<deadline);await new Promise(done=>setTimeout(done,5));}assert.equal(sourceRow().polling_intent,1);assert.deepEqual(await persist(false),{spaceId,pollingEnabled:false});}finally{deliverReceipt?.();deliverReceipt=undefined;await earlier;}assert.equal(sourceRow().polling_intent,0);assert.deepEqual(await listed(),expected(false));assert.deepEqual(notices.slice(beforeRaceNotices).map(n=>n.intent),[0,0]);assert.equal(commandPosts,beforeRace+2);evidence.reorderedReceiptsNeverOverwriteNewerIntent=true;
  evidence.phase='failure_fences';const beforeRefused=commandPosts,beforeAdmission=state(),beforeRejectNotices=notices.length;rejectNext=true;await assert.rejects(persist(true),/admission rejected/);assert.deepEqual(state(),beforeAdmission);assert.equal(commandPosts,beforeRefused+1);assert.equal(notices.length,beforeRejectNotices);evidence.admissionFailureDoesNotWriteNotifyOrReplay=true;
  const beforeLoss=commandPosts,beforeLossNotices=notices.length;loseNext=true;await assert.rejects(persist(false),/outcome unknown/);assert.deepEqual(await listed(),expected(false));await new Promise(done=>setTimeout(done,100));assert.equal(commandPosts,beforeLoss+1);assert.equal(notices.length,beforeLossNotices);evidence.actualCommittedReplyLossDoesNotNotifyOrReplay=true;
  const beforeInterval=state(),beforeIntervalPosts=commandPosts;intervalMs=0;await assert.rejects(persist(true),/GitHub polling is disabled globally/);assert.equal(commandPosts,beforeIntervalPosts);assert.deepEqual(state(),beforeInterval);intervalMs=60_000;evidence.intervalGatePrecedesAdmission=true;
  const global=await store.getGlobalConfig(source);await store.setGlobalConfig(source,{...global,capabilities:{...global.capabilities,rpcConfig:false}});const beforeAuth=state(),beforeAuthPosts=commandPosts;await assert.rejects(persist(false),/RPC configuration capability is disabled/);assert.equal(commandPosts,beforeAuthPosts);assert.deepEqual(state(),beforeAuth);evidence.authorizationPrecedesAdmission=true;
  assert(listGitHubWatchedRepos(main,spaceId).every(r=>!r.pollingEnabled));evidence.finalFlagsCleared=true;assert.equal(mainSqlAttempts,0);assert(maxLoopLagMs<1000);evidence.maxLoopLagMs=maxLoopLagMs;evidence.commandPosts=commandPosts;evidence.notices=notices;evidence.rssBytes=process.memoryUsage().rss;evidence.walBytes=existsSync(`${app.db.getDbPath()}-wal`)?statSync(`${app.db.getDbPath()}-wal`).size:0;evidence.phase='complete';evidence.pass=true;
}finally{measuring=false;if(timer)clearInterval(timer);if(lock){try{lock.exec('ROLLBACK');}catch{}lock.close();}try{await transport?.close();await Promise.all([...processors].map(p=>p.stop()));await app?.cleanup();}finally{GitHubEventExtension.prototype.start=original.startWatcher;JobQueueProcessor.prototype.start=original.start;ExternalEventExtensionManager.prototype.register=original.register;Database.prototype.prepare=original.prepare;globalThis.Worker=original.Worker;globalThis.fetch=original.fetch;evidence.mainSqlAttempts=mainSqlAttempts;evidence.metrics=metrics;writeFileSync(join(run,'evidence/github-polling-wiring.json'),JSON.stringify(evidence,null,2));}}
console.log('ok public polling RPC commits before callbacks/notification/reply; preserves later snapshots and fences unknown outcomes without main target writes');
