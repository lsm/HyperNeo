import { createNeoPlanSignoffCard } from '../../../packages/daemon/src/lib/neo/plan-signoff-card.ts';
import { WorkDeliveryInputRepository } from '../../../packages/daemon/src/storage/repositories/work-delivery-input-repository.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import type { NeoTodo } from '../../../packages/shared/src/types/neo-ask.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { CodingStageFactsRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/stage-facts.ts';
import { codingSessionAssignmentReads } from '../../../packages/daemon/src/lib/neo/packs/coding/session-assignments-worker.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTrackerMirrorRepository } from '../../../packages/daemon/src/storage/repositories/neo-tracker-mirror.ts';
import { setModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
import { workStartConfiguration } from '../../../packages/daemon/src/lib/drivers/start-configuration.ts';
import { seedPrOwner } from './seed-pr-owner.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import { createNeoService } from '../../../packages/daemon/src/lib/neo/packs/runtime.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { publishCodingHumanMerge } from '../../../packages/daemon/src/lib/neo/packs/coding/human-merge-notice.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { configureLogger, LogLevel, subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { createCodingPack } from '../../../packages/daemon/src/lib/neo/packs/coding/pack.ts';
import { CODING_ATTENTION_KINDS } from '../../../packages/daemon/src/lib/neo/packs/coding/attention.ts';
import { createNeoAttention } from '../../../packages/daemon/src/lib/neo/attention/tell.ts';
import { CodingPrEventRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrSweepRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-sweep.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const crossModel = process.argv.includes('cross-model');
const restartBreakdown = process.argv.includes('plan-breakdown-restart');
const planSignoff = process.argv.includes('plan-signoff') || restartBreakdown;
const prematureMerge = process.argv.includes('plan-premature-merge');
const withdrawnPlan = process.argv.includes('plan-withdrawn');
const planBreakdown = planSignoff || prematureMerge || withdrawnPlan || process.argv.includes('plan-breakdown');
const legacyPlan = process.argv.includes('plan-legacy-upgrade');
const planCheck = legacyPlan || process.argv.includes('plan-check');
const cancelReview = process.argv.includes('bot-review-cancel');
const botReviewRepro = process.argv.includes('bot-review-repro') || cancelReview;
const mergeSignoff = process.argv.includes('merge-signoff');
const assignedReview = process.argv.includes('assigned-review') || botReviewRepro;
const linkedCrossRepo = process.argv.includes('linked-issue-cross-repo');
const linkedNoRow = process.argv.includes('linked-issue-no-row');
const linkedIssue = process.argv.includes('linked-issue') || linkedNoRow || linkedCrossRepo;
const humanWaiting=process.argv.includes('human-waiting-ci'),humanSibling=process.argv.includes('human-sibling-ci');
const humanOwner=process.argv.includes('human-owner');
const humanNewHead=process.argv.includes('human-new-head');
const humanUnconfigured=process.argv.includes('human-unconfigured');
const humanDefault=process.argv.includes('human-default')||humanOwner||humanUnconfigured||humanWaiting||humanSibling||humanNewHead;
const ownerCi=process.argv.includes('owner-ci');
const ciStartup=process.argv.includes('ci-startup-queued')||process.argv.includes('ci-startup-running');
const ciRace=process.argv.includes('ci-merge-race');
const stoppedReady=process.argv.includes('ci-stopped-ready');
const ciRetry=process.argv.includes('ci-retry-budget')||stoppedReady;
const pendingLedger=process.argv.includes('approved-no-checks')||ciStartup||stoppedReady;
const largeFiles=process.argv.includes('large-files');
const allPaths=Array.from({length:171},(_,i)=>`src/file-${i}.ts`);
const noChecks=process.argv.includes('no-checks');
const zeroRequired=process.argv.includes('zero-required')||noChecks||pendingLedger;
const limitGone=process.argv.includes('limit-gone'),external=process.argv.includes('external-owned');
const uncertain=process.argv.includes('uncertain-error');
const legacy=process.argv.includes('legacy-open');
const reopen=process.argv.includes('closed-reopen');
const retry=process.argv.includes('retry-once');
const rateLimited=process.argv.includes('rate-limited');
const isolated=process.argv.includes('per-pr');
const run=resolve(process.argv.at(-1)!),host=process.argv.includes('enterprise')?'ghe.company.test':'github.com',revoke=process.argv.includes('policy-revoke'),failed=process.argv.includes('merge-fails'),late=process.argv.includes('late-label'),url=`https://${host}/synthetic/merge/pull/7`,head='a'.repeat(40);
if(host!=='github.com')process.env.GH_HOST=host;
assert.equal(process.env.NODE_ENV,'test');assert.equal(process.env.HOME,join(run,'home'));assert.equal(process.env.HYPERNEO_DATA_DIR,join(run,'data'));
for(const dir of ['evidence','bin'])mkdirSync(join(run,dir),{recursive:true});
process.env.PATH=`${join(run,'bin')}:${process.env.PATH}`;
writeFileSync(join(run,'evidence/gh.jsonl'),'');
const pr={url,closingIssuesReferences:[] as {url:string}[],body:'',state:'OPEN',headRefOid:head,baseRefOid:'d'.repeat(40),isDraft:false,mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',statusCheckRollup:noChecks?[]:[{__typename:'CheckRun',name:'Fixture CI'}],author:{login:'author'},changedFiles:1,files:[{path:'src/app.ts'}],labels:[],mergeCommit:null};
const markdown = '# Expiry design\n\n' + 'Keep the entire original. '.repeat(30);
const incompleteFiles = process.argv.includes('incomplete-plan-files');
const missingBlob = process.argv.includes('missing-plan-blob');
if (planSignoff) pr.files = [{ path: missingBlob ? 'missing.md' : 'design.md' }];
if (incompleteFiles) pr.changedFiles = 2;
if(largeFiles){pr.changedFiles=allPaths.length;pr.files=allPaths.slice(0,100).map(path=>({path}));}
const review={state:'APPROVED',commit_id:head,user:{login:'fixture-bot',type:'Bot'},html_url:url+'#review'};
let published=0;const publish=(extra={})=>writeFileSync(join(run,'fixture.json'),JSON.stringify({pr,reviews:[[review]],labels:[[{name:'bug'}],[{name:'human-merge'}]],updatedAt:new Date(Date.UTC(2026,0,1)+1000*published++).toISOString(),...extra}));publish();
writeFileSync(join(run,'bin/gh'),`#!/usr/bin/env bun
const source = process.argv.find(arg => arg.includes('${head}:app/src/main/java/example/'));
if (source) {
  const text = source.includes('/Greeting.kt') ? '@Composable fun Greeting() {}' : 'data class Store(val id: Int)';
  console.log(JSON.stringify({data:{repository:{f0:{text, isTruncated:false}}}}));
  process.exit(0);
}
const endpoint = process.argv.find(arg => arg.startsWith('repos/synthetic/merge/git/'));
if (endpoint) {
  const bytes = Buffer.from(${JSON.stringify(markdown)});
  const blob = (await import('node:crypto')).createHash('sha1').update('blob ' + bytes.length + String.fromCharCode(0)).update(bytes).digest('hex');
  const tree = 'e'.repeat(40);
  const sha = endpoint.split('/').at(-1);
  const object = endpoint.includes('/commits/') && ['${head}', 'b'.repeat(40)].includes(sha) ? {sha,tree:{sha:tree}}
    : endpoint.endsWith('trees/' + tree) ? {sha:tree,truncated:false,tree:[{path:'design.md',mode:'100644',type:'blob',sha:blob,size:bytes.length}]}
    : endpoint.endsWith('blobs/' + blob) ? {sha:blob,encoding:'base64',size:bytes.length,content:bytes.toString('base64')} : null;
  if (!object) process.exit(1);
  console.log(JSON.stringify({...object,url:'https://api.github.com/' + endpoint}));
  process.exit(0);
}
import{readFileSync,appendFileSync,existsSync,writeFileSync}from'node:fs';import{createLocalSocket}from${JSON.stringify(new URL('../../../packages/daemon/src/lib/pairing/local-credential.ts',import.meta.url).href)};const args=process.argv.slice(2),f=JSON.parse(readFileSync(${JSON.stringify(join(run,'fixture.json'))},'utf8'));appendFileSync(${JSON.stringify(join(run,'evidence/gh.jsonl'))},JSON.stringify(args)+'\\n');if(args.includes('/rate_limit')){if(!f.rateReset)process.exit(1);console.log(JSON.stringify({resources:{graphql:{remaining:0,reset:f.rateReset}}}));process.exit(0);}if(f.sibling&&args.some(a=>a.includes('/pull/8')||a.includes('/pulls/8/')||a.includes('/issues/8/')||a==='number=8')){const pr={...f.pr,url:f.pr.url.replace('/7','/8'),state:f.siblingState||'OPEN',mergeCommit:f.siblingState==='MERGED'?{oid:'c'.repeat(40)}:null};let data;if(args[1]==='merge'){if(args.at(-1)!==pr.headRefOid||args.at(-2)!=='--match-head-commit'||!args.includes('--squash'))process.exit(2);f.siblingState='MERGED';writeFileSync(${JSON.stringify(join(run,'fixture.json'))},JSON.stringify(f));process.exit(0);}else if(args[1]==='view')data=pr;else if(args[1]==='checks')data=[{bucket:'pass',name:'Required',link:pr.url+'/checks'}];else if(args.some(a=>a.includes('CodingMergeFiles')))data=[{data:{repository:{pullRequest:{headRefOid:pr.headRefOid,baseRefOid:pr.baseRefOid,files:{nodes:pr.files,pageInfo:{hasNextPage:false,endCursor:null}}}}}}];else if(args.includes('graphql'))data={data:{repository:{pullRequest:{url:pr.url,headRefOid:pr.headRefOid,reviewThreads:{nodes:[],pageInfo:{hasNextPage:false,endCursor:null}}}}}};else if(args.some(a=>a.endsWith('/reviews')))data=f.reviews;else if(args.some(a=>a.endsWith('/labels')))data=[[]];else process.exit(1);console.log(JSON.stringify(data));process.exit(0);} if(f.checksError&&args[0]==='pr'&&args[1]==='checks'){console.error(f.checksError);process.exit(1);} if(f.zeroRequired&&args[0]==='pr'&&args[1]==='checks'){console.error(f.requiredDiagnostic??(f.noChecks?"no checks reported on the 'fixture' branch":"no required checks reported on the 'fixture' branch"));process.exit(1);} if(f.fail&&args.some(a=>a.includes(f.fail)))process.exit(1);if(f.revoke&&args[0]==='pr'&&args[1]==='checks')await new Promise((done,fail)=>{const ws=createLocalSocket('ws://127.0.0.1:'+f.revoke.port+'/ws',${JSON.stringify(join(run,'data/local-rpc.credential'))}),id='revoke-policy';ws.onopen=()=>ws.send(JSON.stringify({id,type:'REQ',sessionId:'global',method:'operation.invoke',data:{name:'pack.preferences.set',input:{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'mergeBy',value:'owner'}},timestamp:new Date().toISOString(),version:'1.0.0'}));ws.onmessage=e=>{const r=JSON.parse(String(e.data));if(r.id!==id&&r.requestId!==id)return;ws.close();if(r.error||!r.data?.ok)fail(new Error('Synthetic policy RPC failed'));else done();};ws.onerror=()=>fail(new Error('Synthetic policy RPC socket failed'));});const host=args.indexOf('--hostname');if(host>=0&&args[host+1]!==args[host+1].toLowerCase())process.exit(1);if(args[0]==='pr'&&args[1]==='merge'){if(args.at(-1)!==f.pr.headRefOid||args.at(-2)!=='--match-head-commit'||!args.includes('--squash'))process.exit(2);if(f.pendingAfterMerge){f.pr.mergeStateStatus='BLOCKED';f.zeroRequired=true;f.mergeFailed=true;delete f.pendingAfterMerge;writeFileSync(${JSON.stringify(join(run,'fixture.json'))},JSON.stringify(f));}if(f.mergeFailed){if(f.failOnce){f.mergeFailed=false;writeFileSync(${JSON.stringify(join(run,'fixture.json'))},JSON.stringify(f));}console.error(f.mergeError||'Required check still settling');process.exit(1);}f.pr.state='MERGED';f.pr.mergeCommit={oid:'c'.repeat(40)};if(f.uncertain){f.fail='view';writeFileSync(${JSON.stringify(join(run,'fixture.json'))},JSON.stringify(f));console.error('Connection lost after merge');process.exit(1);}writeFileSync(${JSON.stringify(join(run,'fixture.json'))},JSON.stringify(f));process.exit(0);}else if(args[0]==='pr'&&args[1]==='edit'){f.labels=[args.includes('--add-label')?[{name:'human-merge'}]:[]];writeFileSync(${JSON.stringify(join(run,'fixture.json'))},JSON.stringify(f));process.exit(0);}else if(args[0]==='pr'&&args[1]==='view'){if(f.lateLabel&&args.at(-1).startsWith('headRefOid,state')){f.labels=[[{name:'human-merge'}]];delete f.lateLabel;writeFileSync(${JSON.stringify(join(run,'fixture.json'))},JSON.stringify(f));}if(f.race&&!args.at(-1).startsWith('headRefOid,state')){await new Promise(done=>setTimeout(done,80));writeFileSync(${JSON.stringify(join(run,'pr-observed'))},'1');}console.log(JSON.stringify(args.at(-1).startsWith('headRefOid,state')?{headRefOid:f.finalHead||f.pr.headRefOid,state:f.pr.state,baseRefOid:f.finalBase||f.pr.baseRefOid}:args.at(-1).startsWith('url,state,headRefOid,reviews')?{...f.pr,reviews:[]}:f.pr));}else if(args[0]==='pr'&&args[1]==='checks'&&f.emptyChecks)console.log('[]');else if(args[0]==='pr'&&args[1]==='checks')console.log(JSON.stringify([{bucket:f.race&&existsSync(${JSON.stringify(join(run,'pr-observed'))})?'pending':'pass',name:'Required',link:f.pr.url+'/checks'}]));else if(args.some(a=>a.includes('CodingMergeFiles'))){const pages=f.files??[f.pr.files.map(file=>({filename:file.path}))];console.log(JSON.stringify(pages.map((page,i)=>page===null?null:{data:{repository:{pullRequest:{headRefOid:f.pr.headRefOid,baseRefOid:f.pageBase||f.pr.baseRefOid,files:{nodes:page.map(file=>({path:file.filename})),pageInfo:{hasNextPage:i<pages.length-1,endCursor:String(i)}}}}}})));}else if(args.some(a=>a.endsWith('/reviews')))console.log(JSON.stringify(f.reviews));else if(args.some(a=>a.endsWith('/labels'))){if(f.labelRace){writeFileSync(${JSON.stringify(join(run,'label-read'))},'1');const deadline=Date.now()+10000;while(!existsSync(${JSON.stringify(join(run,'label-release'))})){if(Date.now()>deadline)process.exit(3);await new Promise(resolve=>setTimeout(resolve,10));}}console.log(JSON.stringify(f.labels));}else if(args.includes('graphql'))console.log(JSON.stringify({data:{repository:{pullRequest:{url:f.pr.url,headRefOid:f.pr.headRefOid,reviewThreads:{nodes:[],pageInfo:{hasNextPage:false,endCursor:null}}}}}}));else process.exit(1);
`,{mode:0o700});
const network=globalThis.fetch;globalThis.fetch=(()=>{throw new Error('External HTTP forbidden');}) as typeof fetch;
const config=getConfig({port:0,host:'127.0.0.1',dbPath:join(run,'data/daemon.db')});
let neo:ReturnType<typeof createNeoService>|undefined;
let app:Awaited<ReturnType<typeof createDaemonApp>>|undefined,transport:WebSocketClientTransport|undefined,terminal=false;
const holds:string[]=[];let unsubscribe=()=>{};
const evidence:Record<string,unknown>={verified:false,executorActivated:false};
try{
 app=await createDaemonApp({config,verbose:false});await app.spaceRuntimeService.ready();await app.jobProcessor.stop();assert.notEqual(app.server.port,8399);
 let hub=new MessageHub({defaultSessionId:'global'});transport=new WebSocketClientTransport({createSocket:createLocalSocket,url:`ws://127.0.0.1:${app.server.port}/ws`});hub.registerTransport(transport);await transport.connect();
 const rpc=(name:string,input:unknown)=>hub.request<{ok:boolean}>('operation.invoke',{name,input});
 for(const[key,value]of Object.entries({mergeBy:'daemon',mergePolicy:'review_bot',reviewBot:'fixture-bot',humanSignoff:largeFiles?['label:human-merge','docs/design/**']:['label:human-merge']}))assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key,value})).ok);
 assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'global',key:''},key:'watchedRepos',value:['synthetic/merge']})).ok);
 let db=app.db.getDatabase(),ledger=new CodingPrLedgerRepository(db);
 const conversation='20000000-0000-4000-8000-000000009601',root=`neo:${conversation}`;
 if(humanDefault||ciRetry||assignedReview||mergeSignoff||planBreakdown||planCheck){
 db.prepare("INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?,'Synthetic Neo',?,'2026-11-03','2026-11-03','active','worker','{}','{}')").run(root,run);
 new NeoRepository(db).reserveBinding({sessionId:root,kind:'neo',projectId:null});
 }
 if(ciRetry){await app.db.updateGlobalSettings({neo:{packs:[]}});neo=createNeoService(app.db,app.sessionManager,app.messageHub,app.internalEventBus);}
 let humanDelivery=false;
 let conversationReads=0, measureHandoff=false;
 if(process.argv.includes('handoff-worker')){
 db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
 INSERT INTO neo_publications(conversation_id,publication_id,payload_json,created_at)
 SELECT 'other','notice-'||i,'{}','2026-01-01' FROM n`);
 }
 if(humanDefault){
 const prepare=db.prepare.bind(db),runSql=db.run.bind(db);
 db.run=((sql:string,...args:unknown[])=>{if(/UPDATE pack_coding_pr_ledger SET state='waiting_human'/.test(sql))throw new Error('Handoff writes must not run on daemon main');return runSql(sql,...args);}) as typeof db.run;
 db.prepare=((sql:string)=>{
 if(measureHandoff && /SELECT id FROM neo_conversation/.test(sql))conversationReads++;
 if(/UPDATE pack_coding_pr_ledger SET state='waiting_human'|INSERT INTO neo_publications/.test(sql))throw new Error('Handoff writes must not run on daemon main');return prepare(sql);}) as typeof db.prepare;
 }


 configureLogger({level:LogLevel.WARN});unsubscribe=subscribeToStructuredLogs(event=>{if(event.module?.endsWith(':codingdaemonmerge'))holds.push(event.message);});
 const humanNotices:string[]=[],ownerMessages:string[]=[];
 const notices:string[]=[];let deliver=true,rejectSignoff=true,ledgerFails=false;
 const raised:string[]=[],seen=new Set<string>();
 const tellNeo=createNeoAttention({kinds:()=>CODING_ATTENTION_KINDS,read:()=>({covered:false,latestReportAt:null}),hold:async({uuid,text})=>{if(!seen.has(uuid)){seen.add(uuid);notices.push(text);}return true;},dropped:()=>{}});
 const snapshot=()=>JSON.parse(readFileSync(join(run,'fixture.json'),'utf8'));
 const makePack=()=>createCodingPack({database:()=>db,readPrs:async()=>linkedIssue||assignedReview?[{url,state:'OPEN',checks:'passing',review:'approved',head:snapshot().pr.headRefOid}]:[],todoPrs:new CodingTodoPrRepository(db),prLedger:ledger,prEvents:new CodingPrEventRepository(db),prSweep:new CodingPrSweepRepository(db),projectRepos:()=>['synthetic/merge'],prSweepDeps:{human:async(key:string,text:string)=>humanDelivery&&publishCodingHumanMerge({gateway:app!.db.gateway,notify:id=>{assert.equal(id,conversation);humanNotices.push(text);}},key,text),tell:async(_owner,_key,text)=>{if(stoppedReady){ownerMessages.push(text);return true;}if(external&&deliver){notices.push(text);return true;}return false;},wake:async()=>{throw new Error('Merge wakes must go through the attention entry');}},attend:async event=>{const text=String(event.facts.text);if(rejectSignoff&&text.includes('requires human sign-off')){rejectSignoff=false;throw new Error('Synthetic mailbox unavailable');}if(!deliver)return false;raised.push(text);const told='told' in await tellNeo(event,tick);return ciRetry?!!neo!.defaultSessionId()&&'told' in await neo!.attend(event):told;},readLedgerRepo:async()=>{if(ledgerFails)return {error:'synthetic ledger read unavailable'};
 const node={number:7,updatedAt:snapshot().updatedAt??null,body:snapshot().pr.body,title:'Synthetic daemon merge',headRefName:'fixture',headRefOid:snapshot().pr.headRefOid,state:terminal?(external?'MERGED':'CLOSED'):'OPEN',closedAt:terminal?new Date().toISOString():null,isDraft:false,mergeable:'MERGEABLE',reviewDecision:'APPROVED',files:{nodes:largeFiles?allPaths.slice(0,100).map(path=>({path})):[{path:'src/app.ts'}],pageInfo:{hasNextPage:largeFiles}},labels:{nodes:[],pageInfo:{hasNextPage:false}},reviews:{nodes:[{state:'APPROVED',commit:{oid:snapshot().pr.headRefOid},author:{login:'fixture-bot'}}]},commits:{nodes:[{commit:((pendingLedger&&!snapshot().ciReady)||humanWaiting)?{statusCheckRollup:ciStartup?{state:'PENDING'}:null,checkSuites:{totalCount:1}}:(humanSibling||noChecks)?{statusCheckRollup:null,checkSuites:{totalCount:0}}:{statusCheckRollup:{state:'SUCCESS'}}}]}};
 return {data:{rateLimit:{remaining:5000},repository:{nameWithOwner:'synthetic/merge',open:{pageInfo:{hasNextPage:false},nodes:terminal?[]:humanSibling?[node,{...node,number:8,isDraft:true,commits:{nodes:[{commit:{statusCheckRollup:{state:'SUCCESS'}}}]}}]:isolated?[node,{...node,number:8}]:[node]},done:{nodes:terminal?[node]:[]}}}};
 }});
 let pack=makePack();let preferences=await rpc('pack.preferences.list',{});let tick=Date.now();
 const runSweep=()=>pack.sweep!(tick+=61_000);
 const mergeCalls=()=>readFileSync(join(run,'evidence/gh.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(args=>args[0]==='pr'&&args[1]==='merge');
 const seedStoppedBudget=async()=>{for(let i=0;i<3;i++){const[receipt]=await ledger.write('daemonMerge',{kind:'begin',url,head,actor:'daemon:coding-sweep',at:tick+i});assert(receipt);await ledger.write('daemonMerge',{...receipt,kind:'failed',error:'The base branch policy prohibits the merge.',at:receipt.startedAt});await ledger.write('daemonMerge',{...receipt,kind:'void',at:receipt.startedAt});}};
 if (process.argv.includes('policy-worker')) {
   db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
     INSERT INTO neo_pack_preferences(pack,scope_kind,scope_key,key,value_json,set_by,set_at)
     SELECT 'coding','repo','other/repo-'||i,'mergeBy','"owner"','human',1 FROM n`);
   let policyReads = 0;
   const prepare = db.prepare;
   db.prepare = new Proxy(prepare, {
     apply(target, receiver, args) {
       if (String(args[0]).includes('SELECT scope_key FROM neo_pack_preferences')) policyReads++;
       return Reflect.apply(target, receiver, args);
     },
   });
   publish({ labels: [[]] });
   const start = performance.now();
   await runSweep();
   db.prepare = prepare;
   Object.assign(evidence, { policyReads, elapsedMs: performance.now() - start, attempts: mergeCalls().length });
   console.log(JSON.stringify(evidence));
   assert.equal(mergeCalls().length, 1);
   assert.equal(mergeCalls()[0][2], url);
   assert.equal(policyReads, 0);
   evidence.executorActivated = true;
   evidence.verified = true;
 } else if (process.argv.includes('plan-readiness')) {
   rejectSignoff = false;
   const store = new NeoAskTodoRepository(db);
   db.prepare("INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?,'Synthetic Neo',?,'2026-11-03','2026-11-03','active','worker','{}','{}')").run(root,run);
   store.openMatter({ id: 'plan-ask', projectId: null, sessionId: root, originMessageId: null,
     title: 'Implement the design', request: 'Implement after sign-off', createdAt: tick });
   const plan = store.addTodo('plan', 'plan-ask', {
     title: 'Design work', doneWhen: 'Design PR merges', instruction: 'Write the design',
     check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
     named: null, plan: true, approvedAt: tick,
   }, tick);
   new CodingTodoPrRepository(db).record('plan', [
     { url, head, state: 'OPEN', checks: 'passing', review: 'approved' },
   ], tick);
   const ready = () => pack.todos?.plan?.ready(plan);
   await runSweep();
   assert.equal(ledger.list()[0]?.head, head);
   assert.equal(mergeCalls().length, 0, 'the design still needs human sign-off');
   const ghReads = () => readFileSync(join(run, 'evidence/gh.jsonl'), 'utf8').trim().split('\n');
   const before = ghReads().length;
   const [open, sameRead] = await Promise.all([ready(), ready()]);
   assert.deepEqual(open, { ready: true, revision: head }, 'a ready design is usable before merge');
   assert.deepEqual(sameRead, open);
   const oneRefresh = ghReads().slice(before);
   assert.equal(oneRefresh.filter((command) => command.startsWith('["pr","checks",')).length, 1);
   await ready();
   assert.equal(ghReads().length - before, oneRefresh.length, 'readiness reuses its facts on the same ledger revision');
   const nextObservation = (extra = {}) => {
     publish(extra);
     db.prepare("UPDATE pack_coding_pr_ledger SET updated_at = ? WHERE repo = 'synthetic/merge' AND number = 7").run(snapshot().updatedAt);
   };
   nextObservation({ checksError: 'Synthetic required checks unavailable' });
   assert.match((await ready()).reason, /required_checks/);
   nextObservation({ finalHead: 'b'.repeat(40) });
   assert.match((await ready()).reason, /head_base_or_state_changed/);
   nextObservation({ reviews: [[{ ...review, commit_id: 'b'.repeat(40) }]] });
   assert.deepEqual(await ready(), { reason: 'matching_head_bot_approval_required' });
   nextObservation({ pr: { ...pr, mergeStateStatus: 'BLOCKED' } });
   assert.deepEqual(await ready(), { reason: 'github_merge_not_ready' });
   nextObservation({ pr: { ...pr, state: 'CLOSED' } });
   assert.deepEqual(await ready(), { reason: 'design_pr_closed', terminal: true });
   nextObservation();
   assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'mergeBy',value:'owner'})).ok);
   assert.deepEqual(await ready(), { ...open, manual: true });
   assert.equal(mergeCalls().length, 0);
   const mergeHead = 'b'.repeat(40);
   const [attempt] = await ledger.write('daemonMerge', { kind: 'begin', url, head: mergeHead, actor: 'daemon:fixture', at: tick });
   await ledger.write('daemonMerge', { ...attempt, kind: 'finish', commit: 'c'.repeat(40), at: tick + 1 });
   await ledger.write('daemonMerge', { ...attempt, kind: 'notified', at: tick + 2 });
   const merged = await ready();
   assert.deepEqual(merged, { ready: true, revision: mergeHead, merged: true });
   evidence.planReadiness = { open, merged, ghCallsPerRead: oneRefresh.length, mergeCalls: mergeCalls().length };
   evidence.verified = true;
 } else if (planCheck) {
   neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
   const starts: string[] = [];
   const titles: unknown[] = [];
   const model = 'claude-sonnet-4-6';
   const seedModels = () => setModelsCache(new Map([['global', [{ id: model, provider: 'anthropic', available: true }]]]));
   seedModels();
   const checker = 'checker';
   db.prepare("INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?,'Synthetic checker',?,'2026-11-03','2026-11-03','active','worker',?,'{}')")
     .run(checker, run, JSON.stringify({ model }));
   let original = app.sessionManager.getOperationRegistry();
   const send = async (attempt: string, verdict: 'pass' | 'fail', sessionId = checker) => {
     const outcome = await invokeOperation(original, 'message.send', {
       to: root, text: 'The steps omit expiry coverage.',
       check: { attempt, verdict, stepIds: ['check-step'] },
     }, { source: 'internal', role: 'direct_task_worker', sessionId });
     assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
     return outcome.value;
   };
   const recorded = { kind: 'recorded', todoId: 'check-plan' };
   const rejected = { kind: 'rejected', reason: 'plan_check_attempt_closed' };
   const installWorkerFixture = () => app!.sessionManager.setOperationRegistryProvider(() => createOperationRegistry(original.entries.map((entry) =>
     entry.name === 'work.start' ? { ...entry, execute: async (input: Record<string, unknown>, caller) => {
       assert.equal(input.role, 'check');
       const attempt = caller.planCheckAttempt;
       assert(attempt);
       starts.push(attempt);
       titles.push(input.title);
       if (starts.length === 2) assert.deepEqual(await send(attempt, 'fail'), recorded);
       if (starts.length === 3) return { ok: false, reason: 'unsupported_model', detail: 'The checker model was removed.', notSent: true };
       if (starts.length === 4) assert.deepEqual(await send(attempt, 'pass'), recorded);
       return { ok: false, reason: 'unreachable', detail: 'Synthetic start response lost.' };
     } } : entry
   )));
   installWorkerFixture();
   neo.todos.openMatter({ id: 'check-ask', projectId: null, sessionId: root, originMessageId: null,
     title: 'Implement the design', request: 'Implement after sign-off', createdAt: tick });
   neo.todos.addTodo('check-plan', 'check-ask', {
     title: 'Design work', doneWhen: 'Design PR merges', instruction: 'Write the design',
     check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
     named: null, plan: true, approvedAt: tick,
   }, tick);
   neo.todos.addTodo('check-step', 'check-ask', {
     title: 'Implement expiry', doneWhen: 'Expiry is implemented', instruction: 'Preserve key semantics',
     check: null, named: null, dependsOn: ['check-plan'],
   }, tick);
   new CodingTodoPrRepository(db).record('check-plan', [
     { url, head, state: 'OPEN', checks: 'passing', review: 'approved' },
   ], tick);
   const refresh = () => neo!.todoRunner.refresh((message, error) => { throw new Error(message, { cause: error }); });
   await runSweep();
   if (legacyPlan) {
     const [receipt] = await ledger.write('daemonMerge', { kind: 'begin', url, head, actor: 'daemon:fixture', at: 1 });
     await ledger.write('daemonMerge', { ...receipt, kind: 'finish', commit: 'c'.repeat(40), at: 2 });
     publish({ pr: { ...pr, state: 'MERGED', mergedAt: new Date(2).toISOString(), mergeCommit: { oid: 'c'.repeat(40) } } });
     await refresh();
     assert.equal(starts.length, 1, 'an in-flight plan retains its checker after upgrade');
     assert.notEqual(neo.todos.getTodo('check-plan')?.blockedBy, 'failure');
     assert.deepEqual(await send(starts[0], 'pass'), recorded);
     const asked = await invokeOperation(original, 'neo.question.ask', {
       kind: 'choice', askId: 'check-ask', todoId: 'check-plan', text: 'Sign the implementation plan?',
       options: ['Sign'], signoff: true, todos: ['check-step'],
     }, { source: 'internal', role: 'neo', sessionId: root });
     assert(asked.kind === 'completed' && asked.value.ok, JSON.stringify(asked));
     const questionId = asked.value.question.id;
     db.prepare('UPDATE neo_questions SET subject_json = NULL WHERE id = ?').run(questionId);
     assert((await rpc('neo.question.answer', { questionId, answer: 'Sign' })).ok);
     await refresh();
     assert.equal(neo.todos.getTodo('check-plan')?.state, 'done');
     evidence.legacyPlan = { attempt: starts[0], completed: true };
     evidence.verified = true;
   } else {
   if (process.argv.includes('brief-failure')) {
     db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
       INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,config,metadata)
       SELECT 'prior-'||i,'Prior','synthetic','now','now','archived','{}','{}' FROM n`);
     const gateway = app.db.gateway;
     const call = gateway.call;
     const failure = new Error('Synthetic design link lookup failed');
     gateway.call = (async (...args: Parameters<typeof call>) => {
       if (args[0].name === 'coding.todoPrReads' && args[1] === 'planUrls') throw failure;
       return call.apply(gateway, args);
     }) as typeof call;
     const started = performance.now();
     try {
       await assert.rejects(refresh, (error: Error) => error.cause === failure);
     } finally {
       gateway.call = call;
     }
     const saved = neo.todos.getTodo('check-plan')?.planCheck;
     console.log(JSON.stringify({ briefFailed: true, ms: performance.now() - started, starts: starts.length, saved: !!saved }));
     assert.equal(starts.length, 0);
     assert(!saved, 'a failed brief read must not reserve a checker attempt');
   }
   await refresh();
   assert.equal(mergeCalls().length, 0, 'the daemon must hold the design until sign-off');
   assert.equal(starts.length, 1, 'the daemon must start the checker before the design merges');
   assert.match(String(titles[0]), /^HyperNeo .+ 1$/);
   const readPlan = async () => {
     const { entry } = await hub.request<{ entry: { todos: NeoTodo[] } }>(
       'operation.invoke', { name: 'neo.matter.read', input: { matterId: 'check-ask' } }
     );
     return entry.todos.find(({ id }) => id === 'check-plan')!;
   };
   const attempt = async () => {
     const check = neo!.todos.getTodo('check-plan')?.planCheck;
     assert(check && 'attempt' in check);
     return check.attempt;
   };
   const recheck = async (reason: string, sessionId = root) => {
     const result = await invokeOperation(original, 'neo.plan.recheck', { todoId: 'check-plan', reason },
       { source: 'internal', role: 'neo', sessionId });
     assert.equal(result.kind, 'completed');
     return result.value;
   };
   assert.equal((await readPlan()).state, 'todo');
   const first = await attempt();
   assert.equal(first.outcome, null);
   assert.equal(first.key.revision, head);
   assert.deepEqual(await send(first.id, 'pass', root), rejected);
   const prepare = db.prepare;
   let direct = 0;
   db.prepare = function (sql, options) {
     if (/FROM (pack_coding_todo_prs|neo_matters|neo_todos)\b/.test(sql) && ++direct === 1)
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
     return prepare.call(this, sql, options);
   };
   const recheckStart = performance.now();
   try {
     assert.deepEqual(await recheck('Previous attempt is open'), { accepted: false, reason: 'plan_check_not_retryable' });
   } finally {
     db.prepare = prepare;
   }
   console.log(JSON.stringify({ direct, recheckMs: performance.now() - recheckStart }));
   assert.equal(direct, 0);
   assert.equal(starts.length, 1);
   const port = app.server.port;
   await transport.close();
   transport = undefined;
   await neo.dispose();
   neo = undefined;
   await app.cleanup();
   app = undefined;
   const oldListenerClosed = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } })
     .then((socket) => { socket.end(); return false; }, () => true);
   assert(oldListenerClosed);
   app = await createDaemonApp({ config, verbose: false });
   await app.spaceRuntimeService.ready();
   await app.jobProcessor.stop();
   hub = new MessageHub({ defaultSessionId: 'global' });
   transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws` });
   hub.registerTransport(transport);
   await transport.connect();
   original = app.sessionManager.getOperationRegistry();
   installWorkerFixture();
   seedModels();
   neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
   await refresh();
   assert.equal(starts.length, 1, 'an uncertain start must never start twice after daemon restart');
   const restartedDb = app.db.getDatabase();
   const wakeCount = (reason: string) => (restartedDb.prepare("SELECT COUNT(*) AS count FROM job_queue WHERE queue = 'mailbox' AND instr(payload, ?) > 0").get(reason) as { count: number }).count;
   const settleWithoutCheckerRound = async () => {
     await app!.internalEventBus.publish('session.updated', {
       sessionId: root,
       processingState: { status: 'idle' },
     });
     const extra = restartedDb.prepare(`SELECT id FROM job_queue WHERE queue = 'mailbox'
       AND json_extract(payload, '$.message.message.content') LIKE '# Neo attention round%'
       AND instr(json_extract(payload, '$.message.message.content'), '(check-plan):') > 0`).all();
     assert.deepEqual(extra, [], 'checker attempts use their existing wake only');
   };
   restartedDb.prepare("UPDATE neo_todos SET plan_check_json = json_set(plan_check_json, '$.attempt.startedAt', ?) WHERE id = 'check-plan'")
     .run(Date.now() - 30 * 60_000);
   await refresh();
   assert.equal((await attempt()).outcome, 'silent');
   await refresh();
   assert.equal(wakeCount('plan_check_silent'), 1);
   await settleWithoutCheckerRound();
   assert.deepEqual(await send(first.id, 'pass'), rejected);
   assert.deepEqual(await recheck('Retry from someone else', checker), { accepted: false, reason: 'plan_check_unavailable' });
   const settings = process.argv.includes('plan-settings');
   if (settings) {
     const caller = { source: 'internal', role: 'neo', sessionId: root } as const;
     const askStalled = () => invokeOperation(original, 'neo.question.ask', {
       kind: 'choice', askId: 'check-ask', todoId: 'check-plan',
       nonApprovalPurpose: 'Checker settings', text: 'The plan check stalled. Change settings?', options: ['Change settings'],
     }, caller);
     const stalled = await askStalled();
     assert(stalled.kind === 'completed' && stalled.value.ok, JSON.stringify(stalled));
     const proposal = {
       askId: 'check-ask', todoId: 'check-plan', replaces: stalled.value.question.id, requestId: 'retry-check',
       values: [{ pack: 'model-routing', scope: { kind: 'global', key: '' }, key: 'effort',
         value: { default: 'medium', raise: true, never: [] } }],
     };
     const propose = (requestId: string) =>
       invokeOperation(original, 'pack.preferences.ask', { ...proposal, requestId }, caller);
     const proposed = await propose(proposal.requestId);
     assert.deepEqual(await propose(proposal.requestId), proposed);
     const duplicate = await propose('second-responder');
     assert(duplicate.kind === 'completed' && !duplicate.value.ok);
     const late = await askStalled();
     assert(late.kind === 'completed' && !late.value.ok, JSON.stringify(late));
     assert(proposed.kind === 'completed' && proposed.value.ok, JSON.stringify(proposed));
     const { questionId } = proposed.value;
     const open = () => neo!.todos.openSessionQuestions(root).map(q => q.id);
     const before = open();
     const press = { questionId, answer: 'Apply these settings' };
     const gateway = app.db.gateway;
     const call = gateway.call;
     const interrupted = process.argv.includes('retry-unavailable');
     if (interrupted) gateway.call = (async (...args: Parameters<typeof call>) =>
       args[1] === 'planCheckFacts' ? null : call.apply(gateway, args)) as typeof call;
     try {
       assert((await rpc('neo.question.answer', press)).ok);
       assert.equal((await rpc('neo.question.answer', press)).ok, false);
       if (interrupted) assert.equal(starts.length, 1);
     } finally {
       gateway.call = call;
     }
     await refresh();
     await refresh();
     const after = open();
     console.log(JSON.stringify({ before: before.length, after: after.length, retries: starts.length - 1 }));
     assert.deepEqual(before, [questionId]);
     assert.deepEqual(after, []);
     assert.equal(starts.length, 2);
     assert.equal(neo.todos.getQuestion(stalled.value.question.id)?.replacedBy, questionId);
     const declined = await invokeOperation(original, 'pack.preferences.ask', {
       todoId: 'check-plan', requestId: 'keep-check', values: proposal.values,
     }, caller);
     assert(declined.kind === 'completed' && declined.value.ok, JSON.stringify(declined));
     assert((await rpc('neo.question.answer', {
       questionId: declined.value.questionId, answer: 'Keep current settings',
     })).ok);
     assert.equal(starts.length, 2);
     assert.deepEqual(open(), []);
     evidence.planSettings = { before, after, retries: starts.length - 1 };
   } else assert.deepEqual(await recheck('Lost dispatch'), { accepted: true });
   const second = await attempt();
   assert.equal(second.n, 2);
   assert.equal(second.outcome, 'fail');
   assert.equal(second.notes, 'The steps omit expiry coverage.');
   assert.equal(second.reason, settings ? 'Plan settings applied' : 'Lost dispatch');
   assert.deepEqual(await send(second.id, 'pass'), rejected);
   await refresh();
   assert.equal(starts.length, 2);
   await refresh();
   assert.equal(wakeCount('plan_check_failed'), 1);
   await settleWithoutCheckerRound();
   setModelsCache(new Map());
   assert.deepEqual(await recheck('No model is configured'), { accepted: false, reason: 'plan_check_model_unavailable' });
   assert.equal(starts.length, 2);
   assert.equal((await attempt()).outcome, 'silent');
   assert.match((await attempt()).notes, /No usable checker model/);
   assert.equal(wakeCount('plan_check_silent'), 2);
   seedModels();
   assert.deepEqual(await recheck('The provider is back'), { accepted: false, reason: 'plan_check_start_refused' });
   assert.equal(starts.length, 3);
   assert.equal((await attempt()).outcome, 'silent');
   assert.match((await attempt()).notes, /checker model was removed/);
   assert.equal(wakeCount('plan_check_silent'), 3);
   await refresh();
   assert.equal(starts.length, 3, 'confirmed refusals wait for an explicit retry or changed steps');
   assert.equal(wakeCount('plan_check_silent'), 3);
   const edited = await invokeOperation(original, 'neo.todo.edit', { todoId: 'check-step', instruction: 'Preserve key semantics and check expiry' },
     { source: 'internal', role: 'neo', sessionId: root });
   assert(edited.kind === 'completed' && edited.value.ok, JSON.stringify(edited));
   assert.deepEqual(await send(second.id, 'pass'), rejected);
   await refresh();
   const third = await attempt();
   assert.equal(third.n, 1);
   assert.equal(third.outcome, 'pass');
   assert.notEqual(third.key.fingerprint, second.key.fingerprint);
   assert.deepEqual(await send(third.id, 'fail'), rejected);
   assert.equal(starts.length, 4);
   const attempted = await invokeOperation(original, 'neo.question.ask', {
     kind: 'choice', askId: 'check-ask', todoId: 'check-plan', text: 'Sign the implementation plan?',
     options: ['Sign'], signoff: true, todos: ['check-step'],
   }, { source: 'internal', role: 'neo', sessionId: root });
   assert(attempted.kind === 'completed');
   assert.deepEqual(attempted.value, { ok: false, reason: 'plan_signoff_is_daemon_owned' });
   const cards = neo.todos.listQuestions('check-ask').filter(({ cause }) => cause === 'plan-signoff');
   assert.equal(cards.length, 1);
   const subject = cards[0].subject;
   assert.equal(subject?.attempt, third.id);
   evidence.planChecker = { starts: starts.length, titles, attempts: [first, second, third], card: subject, oldListenerClosed, wakes: { silent: wakeCount('plan_check_silent'), failed: wakeCount('plan_check_failed') } };
   evidence.verified = true;
   }
 } else if (planBreakdown) {
   rejectSignoff = false;
   neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
   const starts: { id: string; message: string; role: unknown; identity: unknown[] }[] = [];
   let checkAttempt = '';
   const model = 'claude-sonnet-4-6';
   const refusedModel = 'claude-opus-4-6';
   let ranked = restartBreakdown ? refusedModel : model;
   let refusedStarts = 0;
   const seedChecker = () => {
     if (planSignoff) setModelsCache(new Map([['global', [{ id: ranked, provider: 'anthropic', available: true }]]]));
   };
   seedChecker();
   const stops: string[] = [];
   const place = { machine: 'fixture', folder: run, name: 'workspace' };
   let onStatus: (() => void) | undefined;
   let holdStart: (() => Promise<void>) | undefined;
   function installWorkerFixture() {
   assert(app);
   const workerDb = app.db.getDatabase();
   const original = app.sessionManager.getOperationRegistry();
   app.sessionManager.setOperationRegistryProvider(() => createOperationRegistry(original.entries.map((entry) => {
     if (entry.name === 'work.start') return { ...entry, execute: async (input: Record<string, unknown>, caller) => {
       const id = String(input.todoId);
       const gated = workStartConfiguration.requireIdentity(
         { ...input, adapter: String(input.adapter) } as Parameters<typeof workStartConfiguration.requireIdentity>[0],
         { configurable: true });
       if (planSignoff && 'ok' in gated) return gated;
       if (input.model === refusedModel) {
         refusedStarts += 1;
         return { ok: false, reason: 'unsupported_model', detail: `${refusedModel} is refused by this fixture` };
       }
       await holdStart?.();
       starts.push({ id, message: String(input.message), role: input.role,
         identity: [input.provider, input.model, input.effort] });
       if (input.role === 'check') {
         assert(caller.planCheckAttempt);
         checkAttempt = caller.planCheckAttempt;
         workerDb.prepare("INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES ('signoff-checker','Synthetic checker',?,'2026-11-03','2026-11-03','active','worker',?,'{}')").run(run, JSON.stringify({ model }));
       }
       const ref = { adapter: starts.length === 1 ? 'hyperneo' : 'codex-desktop', id: `worker-${starts.length}` };
       if (ref.adapter === 'hyperneo')
         workerDb.prepare("INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?,'Synthetic breakdown worker',?,'2026-11-03','2026-11-03','active','worker','{}','{}')").run(ref.id, run);
       return { ok: true, value: { ref, place, title: 'Draft steps', status: 'running', lastActivityAt: Date.now() } };
     } };
     if (entry.name === 'work.status') return { ...entry, execute: async (input: { ref: { id: string } }) => {
       const history = input.ref.id === 'worker-1' && onStatus && process.argv.includes('turn-history');
       const report = input.ref.id === 'worker-1' && onStatus && process.argv.includes('report-cards');
       if (input.ref.id === 'worker-1') onStatus?.();
       return { ok: true, value: { ref: input.ref, place, title: 'Draft steps',
         ...(report ? { turnEnds: [{ id: 'current-turn', at: Date.now(), message: 'Draft prepared' }] } : {}),
         ...(history ? { turnEnds: [
           { id: 'prior-one', at: 1, message: 'Earlier draft' },
           { id: 'prior-two', at: 2, message: 'Previous draft' },
         ] } : {}),
         status: stops.includes(input.ref.id) ? 'stopped' : 'running', lastActivityAt: Date.now() } };
     } };
     if (entry.name === 'work.stop') return { ...entry, execute: async (input: { ref: { id: string } }) => {
       stops.push(input.ref.id);
       return { ok: true, value: { stopped: true } };
     } };
     return entry;
   })));
   }
   installWorkerFixture();
   neo.todos.openMatter({ id: 'breakdown-ask', projectId: null, sessionId: root, originMessageId: 'neo-track:breakdown-ask',
     title: 'Implement the design', request: 'Implement the design after sign-off', createdAt: tick });
   neo.todos.addTodo('breakdown-plan', 'breakdown-ask', {
     title: 'Design work', doneWhen: 'Design PR merges', instruction: 'Write the design',
     check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
     named: null, plan: true, deliveryScope: 'design', approvedAt: tick,
   }, tick);
   new CodingTodoPrRepository(db).record('breakdown-plan', [
     { url, head, state: 'OPEN', checks: 'passing', review: 'approved' },
   ], tick);
   const refresh = () => neo!.todoRunner.refresh((message, error) => { throw new Error(message, { cause: error }); });
   await runSweep();
   assert.equal(ledger.list()[0]?.head, head);
   assert.equal(mergeCalls().length, 0, 'the design still needs human sign-off');
   if (process.argv.includes('preview-worker')) {
     db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
       INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,config,metadata)
       SELECT 'prior-'||i,'Prior','synthetic','now','now','archived','{}','{}' FROM n`);
     const todo = neo.todos.getTodo('breakdown-plan')!;
     const ready = await pack.todos!.plan!.ready(todo, 'signoff');
     assert('ready' in ready && ready.preview);
     const prepare = db.prepare;
     let direct = 0;
     db.prepare = function (sql, options) {
       if (sql.includes('FROM pack_coding_todo_prs WHERE todo_id = ?') && ++direct === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       return prepare.call(this, sql, options);
     };
     const consentStart = performance.now();
     const needed = await pack.todos!.plan!.consentNeeded(todo);
     console.log(JSON.stringify({ needed, direct, consentMs: performance.now() - consentStart }));
     assert.equal(needed, true);
     assert.equal(direct, 0);
     const briefStart = performance.now();
     const brief = await pack.todos!.plan!.breakdownBrief!(todo, head);
     console.log(JSON.stringify({ direct, briefMs: performance.now() - briefStart }));
     assert.equal(brief, `Read the design at ${url} head ${head}.`);
     assert.equal(direct, 0);
     const start = performance.now();
     const preview = await ready.preview();
     const elapsedMs = performance.now() - start;
     db.prepare = prepare;
     console.log(JSON.stringify({ direct, elapsedMs, kind: preview.artifacts?.[0]?.kind }));
     assert.equal(preview.artifacts?.[0]?.kind, 'markdown');
     assert.equal(direct, 0);
   }
   await refresh();
   const read = async () => (await hub.request<{ entry: { todos: NeoTodo[] } }>(
     'operation.invoke', { name: 'neo.matter.read', input: { matterId: 'breakdown-ask' } }
   )).entry.todos;
   assert.deepEqual((await read()).map(({ id }) => id), ['breakdown-plan']);
   assert.deepEqual(starts, []);
   if (prematureMerge || withdrawnPlan) {
     if (prematureMerge) {
       const card = neo.todos.listQuestions('breakdown-ask').find(({ state }) => state === 'open');
       assert(card);
       publish({ pr: { ...pr, state: 'MERGED', mergeCommit: { oid: 'c'.repeat(40) } } });
       await refresh();
       const plan = (await read())[0];
       assert.equal(plan.blockedBy, 'failure', JSON.stringify(plan));
       assert.match(plan.blockedReason ?? '', /^plan_merged_without_signoff/);
       assert.equal(neo.todos.getQuestion(card.id)?.state, 'retired');
       const answer = await rpc('neo.question.answer', { questionId: card.id, answer: 'Sign' });
       assert.equal(answer.ok, false);
       assert.deepEqual(starts, []);
       evidence.prematureMerge = { plan, answer };
     } else {
       const withdrawal = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.todo.remove', {
         todoId: 'breakdown-plan', reason: 'The design was withdrawn.',
       }, { source: 'mcp', role: 'neo', sessionId: root });
       assert(withdrawal.kind === 'completed' && withdrawal.value.ok, JSON.stringify(withdrawal));
       await runSweep();
       await runSweep();
       assert.equal(mergeCalls().length, 0);
       const notice = notices.filter((text) => text.includes('no active plan that can be signed'));
       assert.equal(notice.length, 1, JSON.stringify(notices));
       evidence.withdrawn = notice;
     }
     evidence.verified = true;
   } else {
   if (planSignoff) {
     const designCard = neo.todos.listQuestions('breakdown-ask').find(({ state }) => state === 'open');
     assert(designCard?.subject?.scope === 'design', JSON.stringify(designCard));
     assert.deepEqual(designCard.todos, []);
     if (incompleteFiles || missingBlob) {
       assert.equal(designCard.artifacts?.length ?? 0, 0);
       assert.deepEqual(designCard.options, ['Sign']);
       assert(designCard.document?.includes(head));
       console.log('Signable without preview', { incompleteFiles, missingBlob });
       pr.changedFiles = 1;
       pr.files = [{ path: 'design.md' }];
     } else assert.equal(designCard.artifacts?.[0]?.kind, 'markdown');
     assert.match(designCard.text, /No implementation follows/);
     assert((await rpc('neo.question.discard', { questionId: designCard.id, reason: 'Discard requested from the card' })).ok);
     await refresh();
     await refresh();
     const signoffs = neo.todos.listQuestions('breakdown-ask').filter(q => q.cause === 'plan-signoff');
     assert.deepEqual(signoffs.map(q => [q.id, q.state, q.answer]), [[designCard.id, 'retired', null]]);
     assert.equal(mergeCalls().length, 0);
     console.log('Two refreshes after Remove: one retired sign-off, zero replacements and zero merges.');
   }
   db.prepare("UPDATE neo_todos SET delivery_scope='implementation' WHERE id='breakdown-plan'").run();
   if (restartBreakdown) {
     await refresh();
     const [refused] = (await read()).filter(({ id }) => id !== 'breakdown-plan');
     assert.equal(refused?.blockedBy, 'failure', JSON.stringify(refused));
     assert.match(refused.blockedReason ?? '', /unsupported_model/);
     assert.deepEqual(starts, []);
     const attempts = refusedStarts;
     await refresh();
     assert.equal(refusedStarts, attempts, 'a refused job stays blocked while the same line ranks first');
     assert.deepEqual((await read()).map(({ id }) => id).sort(), ['breakdown-plan', refused.id].sort(), 'no new job without a design push');
     ranked = model;
     seedChecker();
     evidence.restartBreakdown = { job: refused.id, refusedStarts, blockedBefore: refused.blockedReason };
   }
   if (process.argv.includes('preview-worker')) {
     const gateway = app.db.gateway;
     const call = gateway.call;
     const prepare = db.prepare;
     let start = 0;
     let direct = 0;
     let breakdownMs = 0;
     let busyMs = 0;
     let followStart = 0;
     let followMs = 0;
     let folderStart = 0;
     let folderMs = 0;
     let folderReads = 0;
     let rescueStart = 0;
     let rescueMs = 0;
     let rescueReads = 0;
     let followReads = 0;
     let dispatchStart = 0;
     let dispatchMs = 0;
     let dispatchReads = 0;
     const started = Promise.withResolvers<void>();
     const release = Promise.withResolvers<void>();
     holdStart = () => {
       started.resolve();
       return release.promise;
     };
     gateway.call = (async (...args: Parameters<typeof call>) => {
       if (followStart && args[0].name === 'coding.turnPrReads' && args[1] === 'own') {
         followMs = performance.now() - followStart;
         followStart = 0;
       }
       if (folderStart && args[1] === 'nudgeContext') {
         folderMs = performance.now() - folderStart;
         folderStart = 0;
       }
       if (rescueStart && args[1] === 'trackerFacts') {
         rescueMs = performance.now() - rescueStart;
         rescueStart = 0;
       }
       if (args[1] === 'breakdownPlan' && dispatchStart) {
         dispatchMs = performance.now() - dispatchStart;
         dispatchStart = 0;
       }
       if (args[1] === 'queueBreakdown' && start) {
         breakdownMs = performance.now() - start;
         start = 0;
       }
       if (args[1] === 'planCheckFacts' && start && breakdownMs) {
         busyMs = performance.now() - start;
         start = 0;
         release.resolve();
       }
       const result = await call.apply(gateway, args);
       if (args[1] === 'trackerFacts' && breakdownMs && !dispatchMs) {
         dispatchStart = performance.now();
         dispatchReads = 0;
       }
       if (args[1] === 'postPlanSignoff' && breakdownMs && !followMs) followStart = performance.now();
       if (args[1] === 'getCheckable' && followMs && !folderStart && !folderMs)
         folderStart = performance.now();
       if (args[1] === 'nudgeContext' && folderMs && !rescueStart && !rescueMs)
         rescueStart = performance.now();
       if (args[1] === 'listLiveBreakdowns') start = performance.now();
       return result;
     }) as typeof call;
     db.prepare = function (sql, options) {
       if (rescueStart && /FROM neo_(todos|matters|todo_sessions)\b/.test(sql) && ++rescueReads === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       if (folderStart && /FROM neo_(todos|matters)\b/.test(sql) && ++folderReads === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       if (followStart && /FROM neo_(todos|matters|todo_sessions)\b/.test(sql) && ++followReads === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       if (dispatchStart && /FROM neo_(todos|matters|todo_sessions)\b/.test(sql) && ++dispatchReads === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       if (start && /FROM neo_(todos|matters)\b/.test(sql) && ++direct === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       return prepare.call(this, sql, options);
     };
     try {
       const initial = refresh();
       await Promise.race([initial, started.promise]);
       await Promise.all([initial, refresh()]);
     } finally {
       release.resolve();
       holdStart = undefined;
       gateway.call = call;
       db.prepare = prepare;
     }
     console.log(JSON.stringify({ direct, breakdownMs, busyMs, dispatchReads, dispatchMs }));
     console.log(JSON.stringify({ followMs, followReads }));
     console.log(JSON.stringify({ folderMs, folderReads }));
     console.log(JSON.stringify({ rescueMs, rescueReads }));
     assert(rescueMs > 0);
     assert.equal(rescueReads, 0);
     assert(folderMs > 0);
     assert.equal(folderReads, 0);
     assert(followMs > 0);
     assert.equal(followReads, 0);
     assert(dispatchMs > 0);
     assert.equal(dispatchReads, 0);
     assert(busyMs > 0);
     assert(breakdownMs > 0);
     assert.equal(direct, 0);
   } else await refresh();
   const before = await read();
   evidence.readyPlanTodos = before;
   const [job] = before.filter(({ id }) => id !== 'breakdown-plan');
   assert(job, 'a ready implementation plan must queue breakdown before design merge');
   assert(!job.dependsOn?.length, 'breakdown must be able to start before the plan finishes');
   if (restartBreakdown) assert.equal(job.id, (evidence.restartBreakdown as { job: string }).job, 'the refused job itself restarts');
   assert.equal(job.state, 'doing', JSON.stringify(job));
   assert.deepEqual(starts.map(({ id }) => id), [job.id]);
   assert.match(starts[0].message, new RegExp(head));
   assert(starts[0].message.includes(url));
   if (planSignoff) assert.deepEqual(starts[0].identity, ['anthropic', model, 'medium']);
   if (process.argv.includes('preview-worker')) {
     const gateway = app.db.gateway;
     const call = gateway.call;
     const prepare = db.prepare;
     let start = 0;
     let reportMs = 0;
     const currentTurn = process.argv.includes('report-cards');
     let cardsMs = 0;
     let receiptCalls = 0;
     let queueReads = 0;
     let observationKey = '';
     if (currentTurn) {
       const inputs = new WorkDeliveryInputRepository(db);
       const delivery = await inputs.accept(job.id, root, { verb: 'todo', todoId: job.id }, 'Prepare draft', Date.now());
       const { neoDerivedId } = await import('../../../packages/daemon/src/lib/neo/derived-id.ts');
       observationKey = neoDerivedId(JSON.stringify(['neo-turn-observed-v2', job.id, delivery, 'hyperneo', 'worker-1', null, 'current-turn']));
       await inputs.recordOutcome(delivery, { ref: { adapter: 'hyperneo', id: 'worker-1' } }, Date.now());
     }
     let reportReads = 0;
     let replyReads = 0;
     let replyMs = 0;
     let wakeStart = 0;
     let wakeMs = 0;
     let wakeReads = 0;
     onStatus = () => {
       if (start && !reportMs) reportMs = performance.now() - start;
     };
     gateway.call = (async (...args: Parameters<typeof call>) => {
       if (wakeStart && !wakeMs && args[1] === 'getTodo' && args[2] === job.id)
         wakeMs = performance.now() - wakeStart;
       if (reportMs && !replyMs && args[1] === 'listCheckable')
         replyMs = performance.now() - start - reportMs;
       const result = await call.apply(gateway, args);
       if (currentTurn && reportMs && !cardsMs && args[1] === 'turnReportFacts')
         cardsMs = performance.now() - start - reportMs;
       if (args[1] === 'followContext' && args[2] === job.id && !wakeStart)
         wakeStart = performance.now();
       if (args[1] === 'syncedActivity') start = performance.now();
       return result;
     }) as typeof call;
     db.prepare = function (sql, options) {
       if (wakeStart && !wakeMs && /FROM (neo_todos|neo_matters|neo_todo_sessions|pack_facts)\b/.test(sql) && ++wakeReads === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       if (currentTurn && cardsMs && !replyMs && /SELECT \* FROM job_queue\s+WHERE queue = \? AND status IN/.test(sql) && ++queueReads === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       if (currentTurn && cardsMs && !replyMs && /message_send_receipts/.test(sql) && ++receiptCalls === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       if (reportMs && !replyMs && /FROM (neo_todos|neo_matters|neo_todo_sessions|pack_facts|neo_questions|work_delivery_inputs)\b/.test(sql) && ++replyReads === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       if (start && !reportMs && /FROM (neo_todos|neo_matters|neo_todo_sessions|pack_facts)\b/.test(sql) && ++reportReads === 1)
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
       return prepare.call(this, sql, options);
     };
     try {
       await refresh();
     } finally {
       onStatus = undefined;
       gateway.call = call;
       db.prepare = prepare;
     }
     console.log(JSON.stringify({ reportMs, reportReads, replyMs, replyReads, cardsMs, receiptCalls, queueReads }));
     if (currentTurn) {
       assert(cardsMs > 0);
       assert(db.prepare("SELECT 1 FROM message_send_receipts WHERE key = ? AND fingerprint = 'v2'").get(observationKey));
       assert.equal(receiptCalls, 0);
       assert.equal(queueReads, 0);
     }
     console.log(JSON.stringify({ wakeMs, wakeReads }));
     assert(wakeMs > 0);
     assert.equal(wakeReads, 0);
     assert(replyMs > 0);
     assert.equal(replyReads, 0);
     assert(reportMs > 0);
     assert.equal(reportReads, 0);
   } else await refresh();
   assert.deepEqual((await read()).map(({ id }) => id), before.map(({ id }) => id));
   const draft = { title: 'Build expiry' + (planSignoff ? ' for cached keys'.repeat(24) : ''), instruction: 'Preserve cache keys', doneWhen: 'Expiry is implemented',
     check: { pack: 'coding', kind: 'pr_merged', params: {} }, after: [] };
   const invokeDraft = (sessionId: string, steps: (typeof draft)[], text: string) =>
     invokeOperation(app!.sessionManager.getOperationRegistry(), 'message.send',
       { to: root, text, kind: 'done', steps }, { source: 'internal', role: 'direct_task_worker', sessionId });
   const send = async (sessionId: string, steps = [draft], text = 'Drafted implementation steps') => {
     const receipt = await invokeDraft(sessionId, steps, text);
     assert.equal(receipt.kind, 'completed', JSON.stringify(receipt));
     return receipt.value;
   };
   const tooManySteps = await invokeDraft('worker-1', Array(21).fill(draft), 'Too many steps');
   assert.equal(tooManySteps.kind, 'failed', 'reject an oversized draft at admission');
   assert.equal(tooManySteps.code, 'invalid_input');
   const tooManyEdges = await invokeDraft('worker-1', [{ ...draft, after: Array(21).fill(0) }], 'Too many dependencies');
   assert.equal(tooManyEdges.kind, 'failed', 'reject oversized dependencies at admission');
   assert.equal(tooManyEdges.code, 'invalid_input');
   assert.deepEqual((await read()).map(({ id, state }) => [id, state]), before.map(({ id, state }) => [id, state]));
   const invalid = await send('worker-1', [{ ...draft, after: [1] }, { ...draft, after: [0] }], 'Cycle');
   assert.deepEqual(invalid, { kind: 'rejected', reason: 'dependency_cycle' });
   const outside = await send('worker-1', [{ ...draft, after: [2] }], 'Dependency outside the draft');
   assert.deepEqual(outside, { kind: 'rejected', reason: 'invalid_plan_step_dependencies' });
   const next = 'b'.repeat(40);
   const gateway = app.db.gateway;
   const call = gateway.call;
   gateway.call = (async (...args: Parameters<typeof call>) => {
     if (args[0].name === 'neo.todoWrites' && args[1] === 'recordBreakdown') {
       publish({ pr: { ...pr, headRefOid: next }, reviews: [[{ ...review, commit_id: next }]] });
       await runSweep();
       assert.equal(ledger.list()[0]?.head, next);
     }
     return call.apply(gateway, args);
   }) as typeof call;
   const raced = await send('worker-1', [draft], 'Head moved during recording').finally(() => {
     gateway.call = call;
   });
   assert.equal(raced.kind, 'rejected', 'reject the draft when the head moves before commit');
   assert.deepEqual((await read()).map(({ id, state }) => [id, state]), before.map(({ id, state }) => [id, state]));
   const stale = await send('worker-1', [draft], 'Stale draft');
   assert.deepEqual(stale, { kind: 'rejected', reason: 'breakdown_revision_changed' });
   await runSweep();
   await refresh();
   const replaced = (await read()).find((todo) => todo.state === 'doing');
   assert(replaced && replaced.id !== job.id);
   assert.deepEqual(starts.map(({ id }) => id), [job.id, replaced.id]);
   assert.deepEqual(stops, ['worker-1']);
   const port = app.server.port;
   await transport.close();
   transport = undefined;
   await neo.dispose();
   neo = undefined;
   await app.cleanup();
   app = undefined;
   const closed = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } })
     .then((socket) => { socket.end(); return false; }, () => true);
   assert(closed, 'the old daemon must release its listener before restart');
   app = await createDaemonApp({ config, verbose: false });
   await app.spaceRuntimeService.ready();
   await app.jobProcessor.stop();
   hub = new MessageHub({ defaultSessionId: 'global' });
   transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws` });
   hub.registerTransport(transport);
   await transport.connect();
   db = app.db.getDatabase();
   ledger = new CodingPrLedgerRepository(db);
   pack = makePack();
   installWorkerFixture();
   seedChecker();
   neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
   await refresh();
   assert.deepEqual(starts.map(({ id }) => id), [job.id, replaced.id]);
   const beforeReport = await read();
   for (const [check, reason] of [
     [{ ...draft.check, pack: 'unknown' }, /^check_required:/],
     [{ ...draft.check, kind: 'unknown' }, /^check_unsupported:/],
     [{ ...draft.check, params: { urls: ['invalid'] } }, /^check_refused: pr_merged_invalid_urls:/],
   ] as const) {
     const refused = await send('codex-desktop:worker-2', [draft, { ...draft, check, after: [0] }], String(reason));
     assert.equal(refused.kind, 'rejected', 'reject a draft with an invalid completion check');
     assert.match(refused.reason, reason);
   }
   const claimed = { ...draft, check: { ...draft.check, params: { urls: [url.replace('/7', '/8')] } } };
   const duplicate = await send('codex-desktop:worker-2', [
     claimed, { ...claimed, title: 'Duplicate PR', after: [0] },
   ], 'Duplicate pull request ownership');
   assert.equal(duplicate.kind, 'rejected', 'reject two draft steps that claim the same PR');
   assert.match(duplicate.reason, /^check_refused: pr_already_tracked:/);
   assert.deepEqual((await read()).map(({ id, state }) => [id, state]), beforeReport.map(({ id, state }) => [id, state]));
   const implementationRepo = 'synthetic/implementation';
   const implementationPR = `https://${host}/${implementationRepo}/pull/8`;
   const implementation = { ...draft, check: { ...draft.check, params: { urls: [implementationPR] } } };
   const cli = Bun.spawn([
     process.execPath, 'packages/cli/main.ts', 'send', root, '--from', 'codex-desktop:worker-2',
     '--breakdown', JSON.stringify([implementation, { ...draft, title: 'Verify expiry', after: [0] }]),
     'Drafted implementation steps',
   ], { stdout: 'pipe', stderr: 'pipe' });
   const [cliExit, stdout, stderr] = await Promise.all([
     cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text(),
   ]);
   assert.equal(cliExit, 0, stderr);
   const receipt = JSON.parse(stdout);
   assert.deepEqual(receipt, { kind: 'recorded', todoId: replaced.id }, 'the CLI must record structured steps');
   assert.match(starts[1].message, /hyperneo send <neo> --breakdown/);
   const final = await read();
   const build = final.find((todo) => todo.title === draft.title);
   const verify = final.find((todo) => todo.title === 'Verify expiry');
   assert(build && verify);
   assert.equal(build.doneWhen, `${implementationRepo}#8 merged`);
   const placedRepo = await app.db.gateway.call(codingSessionAssignmentReads, 'repo', build.id);
   assert.equal(placedRepo, `${host}/${implementationRepo}`, 'dispatch must resolve the step PR repository');
   assert.deepEqual(build.dependsOn, ['breakdown-plan']);
   assert.deepEqual(verify.dependsOn, ['breakdown-plan', build.id]);
   assert.equal(final.find(({ id }) => id === replaced.id)?.state, 'done');
   assert.equal(mergeCalls().length, 0);
   assert.equal(final.find(({ id }) => id === 'breakdown-plan')?.state, 'todo');
   await refresh();
   assert.deepEqual((await read()).map(({ id }) => id), final.map(({ id }) => id));
   if (planSignoff) {
     assert(starts.some((start) => start.role === 'check' && start.message.includes(url)));
     assert(checkAttempt, JSON.stringify({ plan: neo.todos.getTodo('breakdown-plan'), ledger: ledger.list()[0], starts }));
     const registry = app.sessionManager.getOperationRegistry();
     const agent = (name: string, input: unknown) =>
       invokeOperation(registry, name, input, { source: 'mcp', role: 'neo', sessionId: root });
     const verdict = await invokeOperation(registry, 'message.send', {
       to: root, text: 'The steps cover the design.', check: { attempt: checkAttempt, verdict: 'pass', stepIds: [build.id, verify.id] },
     }, { source: 'internal', role: 'direct_task_worker', sessionId: 'signoff-checker' });
     assert(verdict.kind === 'completed', JSON.stringify(verdict));
     assert.deepEqual(verdict.value, { kind: 'recorded', todoId: 'breakdown-plan' });
     if (process.argv.includes('preview-worker')) {
       const stale = { todoId: 'breakdown-plan', revision: head, manual: false, packIds: ['coding'], now: Date.now() };
       assert.notEqual(head, next);
       assert.equal(await neo.todos.write('postPlanSignoff', stale), false);
       assert.equal(await neo.todos.write('postPlanSignoff', { ...stale, revision: next, packIds: [] }), false);
       let notifications = 0;
       const post = createNeoPlanSignoffCard({ store: neo.todos, changed: () => { notifications++; } }, () => [pack]);
       const prepare = db.prepare;
       let direct = 0;
       db.prepare = function (sql, options) {
         if (/FROM (pack_coding_todo_prs|neo_todos|neo_questions)\b/.test(sql) && ++direct === 1)
           Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
         return prepare.call(this, sql, options);
       };
       const start = performance.now();
       try {
         await post('breakdown-plan');
       } finally {
         db.prepare = prepare;
       }
       console.log(JSON.stringify({ direct, signoffMs: performance.now() - start }));
       assert.equal(direct, 0);
       assert.equal(notifications, 1);
       await post('breakdown-plan');
       assert.equal(notifications, 1);
       assert(neo.todos.listQuestions('breakdown-ask').some((q) => q.cause === 'plan-signoff' && q.state === 'open'));
     }
     await refresh();
     await refresh();
     const { entry } = await hub.request('operation.invoke', { name: 'neo.matter.read', input: { matterId: 'breakdown-ask' } });
     const all = neo.todos.listQuestions('breakdown-ask').filter(({ cause }) => cause === 'plan-signoff');
     const current = all.filter(({ state }) => state === 'open');
     assert.equal(current.length, 1);
     const [stored] = current;
     assert(stored.subject?.scope === 'implementation');
     assert.equal(stored.subject.attempt, checkAttempt);
     const card = entry.questions.find(({ id }) => id === stored.id);
     assert(card);
     assert.deepEqual(card.options, ['Sign']);
     assert.deepEqual(card.todos, [build.id, verify.id]);
     console.log('Sign-off characters', card.text.length, 'attachments', card.artifacts?.length ?? 0);
     assert(card.text.length <= 400 && !card.text.includes('# Expiry design'));
     assert.deepEqual(card.textCodes, [
       { code: 'question.planSignoff', params: { steps: '' } },
       { code: 'question.planSignoffBotApproved', params: { bot: 'fixture-bot', engine: '' } },
       { code: 'question.planSignoffCrossNone', params: {} },
       { code: 'question.planSignoffCiGreen', params: { checks: '1' } },
     ]);
     assert(card.text.endsWith(' Review bot fixture-bot approved this commit; no cross-model review on this commit; required checks pass (1).'));
     assert(!card.text.includes(build.title) && !card.text.includes(verify.title));
     assert.match(card.document ?? '', /Preserve cache keys/);
     assert(card.document?.includes(build.title) && card.document.includes(verify.title));
     assert.equal(card.artifacts?.length, 1);
     const preview = await hub.request('operation.invoke', { name: 'artifact.file.read', input: { artifactId: card.artifacts[0].artifactId } });
     assert(preview.accepted && preview.complete);
     const metadata = await hub.request('operation.invoke', { name: 'artifact.file.get', input: { artifactId: card.artifacts[0].artifactId } });
     assert.equal(metadata.metadata.revision.commitSha, next);
     assert.equal(Buffer.from(preview.data, 'base64').toString(), markdown);
     assert(all.some(({ state, subject }) => state === 'retired' && subject?.scope === 'design'));
     const settledByChat = await agent('neo.question.recordReply', {
       questionId: card.id, messageId: '20000000-0000-4000-8000-000000009602', answer: 'Sign',
     });
     assert(settledByChat.kind === 'completed');
     assert.match(settledByChat.value.reason, /^button_required/);
     await runSweep();
     assert.equal(mergeCalls().length, 0);
     assert.equal(starts.length, 3);
     const openSignoffs = () => neo!.todos.listQuestions('breakdown-ask').filter(({ cause, state }) => cause === 'plan-signoff' && state === 'open');
     await refresh();
     assert.deepEqual(openSignoffs().map(({ id }) => id), [card.id], 'unchanged facts keep the same card');
     const movedPr = { ...pr, headRefOid: next };
     publish({ pr: movedPr, reviews: [[{ ...review, commit_id: next, state: 'CHANGES_REQUESTED' }]] });
     db.prepare("UPDATE pack_coding_pr_ledger SET state = 'changes_requested' WHERE number = 7").run();
     await refresh();
     assert.equal(openSignoffs().length, 0, 'requested changes retire the open card');
     publish({ pr: movedPr, reviews: [[{ ...review, commit_id: next, body: 'Engine `codex` (gpt-6.1-terra)' }]] });
     db.prepare("UPDATE pack_coding_pr_ledger SET state = 'approved_green', updated_at = updated_at + 1 WHERE number = 7").run();
     await refresh();
     const [reissued] = openSignoffs();
     assert(reissued && reissued.id !== card.id && reissued.text.includes('(codex, gpt-6.1-terra)'));
     assert.equal(reissued.artifacts?.length, 1);
     evidence.signoffFacts = { retired: card.id, reissued: reissued.id, text: reissued.text };
     const signed = await rpc('neo.question.answer', { questionId: reissued.id, answer: 'Sign' });
     assert(signed.ok, JSON.stringify(signed));
     for (const [name, input] of [
       ['neo.todo.edit', { todoId: build.id, title: 'Replace checked step' }],
       ['neo.todo.remove', { todoId: 'breakdown-plan', reason: 'Test withdrawal' }],
       ['neo.todo.add', { askId: 'breakdown-ask', title: 'Unsigned work', instruction: 'Build new work', check: draft.check, after: ['breakdown-plan'], plan: false, named: { workKind: 'coding.write' }, estimate: { files: 1, lines: 10, testLines: 10, by: 'neo' } }],
     ] as const) {
       const frozen = await agent(name, input);
       assert(frozen.kind === 'completed', JSON.stringify(frozen));
       assert.match(frozen.value.reason, /^plan_step_signed/, JSON.stringify(frozen));
     }
     await runSweep();
     assert.equal(mergeCalls().length, 1);
     assert.equal(mergeCalls()[0].at(-1), next);
     db.prepare("UPDATE neo_todos SET plan_check_json = json_set(plan_check_json, '$.attempt.key.revision', ?) WHERE id = 'breakdown-plan'").run(head);
     await refresh();
     const finished = await read();
     assert.equal(finished.find(({ id }) => id === 'breakdown-plan')?.state, 'done');
     assert.equal(finished.find(({ id }) => id === build.id)?.state, 'doing');
     assert.equal(finished.find(({ id }) => id === verify.id)?.state, 'todo');
     assert.deepEqual(starts.map(({ id }) => id), [job.id, replaced.id, 'breakdown-plan', build.id]);
     assert.deepEqual(starts.at(-1)!.identity, ['anthropic', model, 'medium']);
     evidence.planSignoff = { answer: signed, merge: mergeCalls()[0], started: build.id, checker: checkAttempt, liveCardsBeforeSigning: current.length };
   } else {
     assert.equal(starts.length, 2);
   }
   evidence.breakdown = { starts, stops, invalid, outside, raced, stale, duplicate, receipt, cliExit, placedRepo, build, verify, oldListenerClosed: closed, restarted: true };
   evidence.verified = true;
   }
 } else if (process.argv.includes('label-invalidation-race')) {
   rejectSignoff = false;
   publish({ labelRace: true });
   const pending = runSweep();
   try {
     const deadline = Date.now() + 10_000;
     while (!existsSync(join(run, 'label-read'))) {
       assert(Date.now() < deadline, 'Label read must enter its barrier');
       await new Promise(resolve => setTimeout(resolve, 10));
     }
     const label = pack.operations!.find(op => op.name === 'neo.coding.merge.human')!;
     assert.deepEqual(await label.execute({ url, enabled: false }, { role: 'neo' } as never), { accepted: true });
   } finally { writeFileSync(join(run, 'label-release'), '1'); await pending; }
   assert.equal(mergeCalls().length, 0);
   await runSweep();
   assert.equal(mergeCalls().length, 1, 'In-flight stale facts must not overwrite explicit invalidation');
   evidence.inFlightInvalidationPreserved = true;
   evidence.verified = true;
 } else if (process.argv.includes('merge-status-settles')) {
   rejectSignoff = false;
   const updatedAt = '2026-11-16T12:00:00Z';
   const heldStatus = process.argv.includes('unknown') ? 'UNKNOWN' : 'BLOCKED';
   publish({ labels: [[]], pr: { ...pr, mergeStateStatus: heldStatus }, updatedAt, zeroRequired: true });
   await runSweep();
   assert.equal(ledger.list()[0].state, 'approved_green');
   assert.equal(mergeCalls().length, 0, 'GitHub has not cleared the PR for merge');
   assert(holds.some(text => text.includes('github_merge_not_ready')));

   deliver = false;
   publish({ labels: [[]], updatedAt, zeroRequired: true });
   tick += 5 * 60_000 - 61_000;
   await runSweep();
   assert.deepEqual(mergeCalls(), [['pr', 'merge', url, '--squash', '--match-head-commit', head]],
     `${heldStatus} → CLEAN must merge at the next sweep even when updatedAt is unchanged`);
   assert.equal((await ledger.write('daemonMerge', { kind: 'list' }))[0]?.mergeCommit, 'c'.repeat(40));
   deliver = true;
   await runSweep();
   assert.equal(mergeCalls().length, 1);
   assert.deepEqual(await rpc('pack.preferences.list', {}), preferences);
   evidence.heldStatus = heldStatus;
   evidence.mergeCommands = mergeCalls();
   evidence.verified = true;
 } else if (process.argv.includes('unchanged-pr')) {
   rejectSignoff = false;
   const reads = () => readFileSync(join(run, 'evidence/gh.jsonl'), 'utf8').split('\n').filter(Boolean).length;
   publish({ labels: [[]], reviews: [[{ ...review, commit_id: 'b'.repeat(40) }]], updatedAt: '2026-11-16T12:00:00Z' });
   await runSweep();
   const firstReads = reads();
   assert(firstReads > 0, 'The first sweep must read merge facts');
   await runSweep();
   assert.equal(reads(), firstReads, 'An unchanged PR must not be read again');
   assert.equal(mergeCalls().length, 0);
   publish({ labels: [[]], updatedAt: '2026-11-16T12:05:00Z' });
   await runSweep();
   assert(reads() > firstReads, 'A PR updated on GitHub must be read again');
   assert.deepEqual(mergeCalls(), [['pr', 'merge', url, '--squash', '--match-head-commit', head]]);
   evidence.firstSweepReads = firstReads;
   evidence.unchangedSweepReads = 0;
   evidence.updatedPrMergedOnce = true;
   evidence.verified = true;
 } else if (mergeSignoff) {
   const storedBefore = process.argv.includes('stored-before');
   const store = new NeoAskTodoRepository(db);
   store.openMatter({ id: 'signoff-ask', sessionId: root, projectId: null,
     originMessageId: null, title: 'Synthetic sign-off', request: 'Ship', createdAt: 1 });
   const todo = store.addTodo('signoff-todo', 'signoff-ask', { title: 'Synthetic change',
     instruction: 'Build', named: null, doneWhen: 'Merged',
     check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } } }, 2);
   store.updateTodo(todo, { state: 'doing' }, 3);
   new CodingTodoPrRepository(db).record(todo.id,
     [{ url, state: 'OPEN', checks: 'passing', review: 'approved', head }], tick);
   if (process.argv.includes('compose')) {
     publish({pr: {...pr, files: [{path: 'app/src/main/java/example/Greeting.kt'}]}});
     await runSweep();
     assert.equal(store.listQuestions('signoff-ask').length, 0, 'Compose requires previews');
     assert.equal(mergeCalls().length, 0);
     console.log('Greeting.kt with @Composable: 0 cards, 0 merges.');
     pr.files = [{path: 'app/src/main/java/example/Store.kt'}];
     publish();
     tick += 600_000;
   }
   await runSweep();
   assert.equal(mergeCalls().length, 0, 'An unsigned head must not merge');
   const [first, ...others] = store.listQuestions('signoff-ask');
   let card = first;
   if (process.argv.includes('reissue')) {
     assert(store.retireQuestion(first, 'Review paused', null, Date.now()));
     const attempted = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask', {
       kind: 'choice', text: 'Merge this change?', options: ['Merge'], buttonOnly: true,
       intent: { pack: 'coding', kind: 'merge_approval' },
       retireWhen: { pack: 'coding', kind: 'pr_merged', params: { urls: [url], head } },
     }, { source: 'internal', role: 'neo', sessionId: root });
     assert(attempted.kind === 'completed');
     console.log('Separate approval', JSON.stringify(attempted.value));
     const duplicate = store.listQuestions('signoff-ask').find(q => q.state === 'open');
     if (duplicate) {
       const press = await rpc('neo.question.answer', { questionId: duplicate.id, answer: 'Merge' });
       assert(press.ok);
       console.log('Separate approval pressed');
     }
     const hold = store.askQuestion('review-hold', 'signoff-ask', {
       kind: 'choice', text: 'Review complete?', options: ['Done'], todoId: todo.id,
       multiple: false, yesLabel: null, noLabel: null,
     }, Date.now());
     tick += 600_000;
     await runSweep();
     assert.deepEqual(store.listQuestions('signoff-ask').filter(q => q.state === 'open').map(q => q.id), [hold.id]);
     assert(store.retireQuestion(hold, 'Review complete', null, Date.now()));
     tick += 600_000;
     await runSweep();
     await runSweep();
     const open = store.listQuestions('signoff-ask').filter(q => q.state === 'open');
     console.log('Fresh cards', open.length, 'merges', mergeCalls().length);
     assert.equal(open.length, 1);
     assert.match(JSON.stringify(attempted.value), /merge_signoff_is_daemon_owned/);
     assert.equal(mergeCalls().length, 0);
     assert.equal(store.getQuestion(first.id)?.state, 'retired');
     card = open[0];
     assert.notEqual(first.id, card.id);
   }
   assert.equal(others.length, 0);
   assert.equal(card.cause, 'coding-merge-signoff');
   if (storedBefore) db.prepare('UPDATE neo_questions SET subject_json = NULL WHERE id = ?').run(card.id);
   const find = (value: unknown): Record<string, unknown> | undefined => {
     if (!value || typeof value !== 'object') return undefined;
     const item = value as Record<string, unknown>;
     if (item.id === card.id && item.options) return item;
     return Object.values(item).map(find).find(Boolean);
   };
   const listed = find(await rpc('neo.snapshot', {}));
   assert(listed, 'the snapshot must list the open card');
   evidence.card = listed;
   assert.deepEqual(listed.optionCodes, [{ code: 'question.mergePress', params: {} }]);
   assert.deepEqual(listed.textCodes, storedBefore ? undefined
     : [{ code: 'question.mergeSignoffReviewed', params: { url, head: head.slice(0, 12), checks: '1' } }]);
   if (process.argv.includes('late-ui')) {
     publish({ labels: [[{ name: 'human-merge' }], [{ name: 'UI' }]] });
     assert((await rpc('neo.question.answer', { questionId: card.id, answer: 'Merge' })).ok);
     await app.jobProcessor.tick();
     await app.jobProcessor.stop();
     assert.equal(store.getQuestion(card.id)?.state, 'retired');
     assert.equal(mergeCalls().length, 0);
     publish();
     tick += 600_000;
     await runSweep();
     card = store.listQuestions('signoff-ask').find(q => q.state === 'open')!;
     assert(card && card.id !== first.id);
     evidence.lateUiRetired = true;
   }
   const answered = await rpc('neo.question.answer', { questionId: card.id, answer: 'Merge' });
   assert(answered.ok, JSON.stringify(answered));
   await app.jobProcessor.tick();
   await app.jobProcessor.stop();
   const signed = store.getQuestion(card.id)!;
   assert.equal(signed.answeredBy, 'button');
   assert.deepEqual([signed.answer].flat(), ['Merge']);
   assert.equal(mergeCalls().length, 0, 'Signing only records the decision');
   if (process.argv.includes('late-ui')) {
     publish({ labels: [[{ name: 'human-merge' }], [{ name: 'ui' }]] });
     tick += 600_000;
     await runSweep();
     assert.equal(mergeCalls().length, 0, 'A new UI label invalidates text-only consent');
     evidence.lateUiHeldAfterAnswer = true;
     publish();
   }
   if (process.argv.includes('reissue')) {
     for (const change of [{ reviews: [[]] }, { pr: { ...pr, mergeStateStatus: 'UNSTABLE' } },
       { fail: '/labels' }, { finalHead: 'b'.repeat(40) }]) {
       publish(change);
       tick += 600_000;
       await runSweep();
       assert.equal(mergeCalls().length, 0, JSON.stringify(change));
     }
     publish();
   }
   tick += 600_000;
   await runSweep();
   await runSweep();
   assert.deepEqual(mergeCalls(), [['pr', 'merge', url, '--squash', '--match-head-commit', head]]);
   evidence.signed = { answer: signed.answer, answeredBy: signed.answeredBy };
   evidence.mergeCommands = mergeCalls();
   evidence.verified = true;
 } else if (process.argv.includes('signoff-throttle')) {
   rejectSignoff = false;
   const reads = () => readFileSync(join(run, 'evidence/gh.jsonl'), 'utf8').split('\n').filter(Boolean).length;
   await runSweep();
   const firstReads = reads();
   await runSweep();
   assert.equal(reads(), firstReads, 'Held head must avoid redundant GitHub reads');
   tick += 600_000;
   await runSweep();
   assert(reads() > firstReads, 'Expired hold must refresh');
   assert.equal(mergeCalls().length, 0);
   publish({ labels: [[]] });
   assert((await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/merge' }, key: 'humanSignoff', value: [] })).ok);
   await runSweep();
   assert.equal(mergeCalls().length, 1, 'Policy event must immediately refresh all gates');
   evidence.heldReads = firstReads;
   evidence.sameHeadReadsSkipped = true;
   evidence.expiredHoldRefreshed = true;
   evidence.policyEventMerged = true;
   evidence.verified = true;
 } else if (crossModel) {
   assert((await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/merge' },
     key: 'crossModelReview', value: true })).ok);
   preferences = await rpc('pack.preferences.list', {});
   pr.body = 'Agent: claude-opus-5-5 (effort: medium) via Claude';
   publish({ labels: [[]] });
   const stages = new CodingStageFactsRepository(db);
   const passed = (model: string) => ({ url, head, stage: 'review' as const, verdict: 'pass' as const,
     actor: { kind: 'agent' as const, id: 'synthetic-reviewer', model, harness: 'Codex' },
     acceptanceContract: 'contract', evidence: ['synthetic review'] });
   await runSweep(); await runSweep();
   assert.equal(mergeCalls().length, 0);
   assert.equal(ledger.list()[0].state, 'waiting_cross_review');
   evidence.botApprovedGreenWaits = ledger.list()[0].state;
   assert(stages.record(passed('claude-opus-5-5')));
   await runSweep(); await runSweep();
   assert.equal(mergeCalls().length, 0);
   assert.equal(ledger.list()[0].state, 'waiting_cross_review');
   evidence.sameModelReviewHeld = true;
   assert(stages.record(passed('gpt-6.1-sol')));
   await runSweep(); await runSweep(); await runSweep();
   assert.deepEqual(mergeCalls(), [['pr', 'merge', url, '--squash', '--match-head-commit', head]]);
   assert.deepEqual(await rpc('pack.preferences.list', {}), preferences);
   evidence.differentModelMergedOnce = true;
   evidence.mergeCommands = mergeCalls();
   evidence.savedPreferencesUnchanged = true;
   evidence.verified = true;
 } else if (assignedReview) {
   assert(![8399, 8499].includes(app.server.port));
   const prepare = db.prepare.bind(db);
   db.prepare = ((sql: string) => {
     assert(!sql.includes('SELECT f.value_json AS assignment'), 'Review holds must be read off the daemon main thread');
     return prepare(sql);
   }) as typeof db.prepare;
   rejectSignoff = false;
   const store = new NeoAskTodoRepository(db);
   store.openMatter({ id: 'review-ask', sessionId: root, projectId: null,
     originMessageId: null, title: 'Synthetic review', request: 'Review', createdAt: 1 });
   const todo = store.addTodo('review-todo', 'review-ask', { title: 'Synthetic change',
     instruction: 'Build', named: null, doneWhen: 'Merged',
     check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } } }, 2);
   store.updateTodo(todo, { state: 'doing' }, 3);
   const stages = new CodingStageFactsRepository(db);
   stages.observeHead(url, head, tick);
   const actor = { kind: 'agent' as const, id: 'synthetic-reviewer', harness: 'hyperneo', model: 'review-model' };
   const ref = { adapter: 'hyperneo', id: actor.id };
   pr.body = 'Agent: gpt-6.1-sol (effort: medium) via Codex';
   publish();
   new NeoTodoSessionRepository(db).bind(todo.id, { adapter: 'hyperneo', id: 'synthetic-writer' }, tick);
   const assignReview = async (handoff?: unknown) => {
     const outcome = await invokeOperation(app!.sessionManager.getOperationRegistry(), 'neo.coding.assign', {
       todoId: todo.id, url, head: pr.headRefOid, stage: 'review', acceptanceContract: 'contract', candidates: [],
       ...(handoff ? { handoff } : {}),
     }, { source: 'rpc', principal: 'local', role: 'neo' });
     assert.equal(outcome.kind, 'completed');
     return (outcome as { value: { ok: boolean; assignment: { bot?: string; actor?: unknown; ref?: unknown } } }).value;
   };
   const result = await assignReview();
   evidence.publicAssignment = result;
   assert(result.ok, JSON.stringify(result));
   assert.equal(result.assignment.bot, 'fixture-bot');
   assert.equal(result.assignment.actor, undefined);
   assert.equal(result.assignment.ref, undefined);
   const held = () => raised.filter((text) => text.includes('requires human sign-off'));
   await runSweep();
   assert.equal(held().length, 1, 'Bot approval alone does not cover independent review');
   evidence.botOnlyWakes = held().length;
   await app.db.createSession({ id: ref.id, title: 'Synthetic reviewer', workspacePath: run,
     createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active',
     config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0,
       outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
   const delivered = await invokeOperation(app.sessionManager.getOperationRegistry(), 'work.send', {
     todoId: todo.id, ref, from: root, message: 'Review the synthetic change',
   }, { source: 'internal', role: 'neo', sessionId: root });
   evidence.handoffDelivery = delivered;
   assert.equal(delivered.kind, 'completed');
   const waitDelivery = async (message: string) => {
     app!.jobProcessor.start();
     let accepted: ReturnType<WorkDeliveryInputRepository['list']>[number]['outcome'];
     try {
       const deadline = Date.now() + 15_000;
       do {
         accepted = new WorkDeliveryInputRepository(db).list(ref).find(input => input.todoId === todo.id && input.message === message)?.outcome;
         if (accepted && 'ref' in accepted && accepted.delivery?.delivered) return accepted;
         await new Promise(resolve => setTimeout(resolve, 50));
       } while (Date.now() < deadline);
       throw new Error(`Synthetic delivery did not settle: ${JSON.stringify(accepted)}`);
     } finally { await app!.jobProcessor.stop(); }
   };
   const accepted = await waitDelivery('Review the synthetic change');
   assert((await assignReview({ state: 'pending', ref, receipt: accepted.receipt })).ok);
   const beforeCovered = held().length;
   await runSweep();
   await runSweep();
   evidence.observedHoldWakes = held().length - beforeCovered;
   assert.equal(held().length, beforeCovered);
   assert.equal(mergeCalls().length, 0);
   evidence.coveredHoldWakes = held().length - beforeCovered;
   evidence.reviewReadOffMainThread = true;
   store.askQuestion('review-decision', 'review-ask', { todoId: todo.id,
     text: 'Choose next step', kind: 'reply', options: null, multiple: false,
     noLabel: null, yesLabel: null }, tick);
   await runSweep();
   assert.equal(held().length, beforeCovered + 1);
   evidence.humanDecisionWakes = 1;
   store.retireQuestion(store.listQuestions('review-ask')[0], 'Synthetic decision resolved', null, tick);
   await runSweep();
   assert.equal(held().length, beforeCovered + 1);
   const terminalState = cancelReview ? 'cancelled' : 'returned';
   assert((await assignReview({ state: terminalState, ref })).ok);
   await runSweep();
   assert.equal(held().length, beforeCovered + 2);
   evidence.retiredReviewState = terminalState;
   evidence.finishedReviewWakes = 1;
   pr.headRefOid = 'b'.repeat(40);
   review.commit_id = pr.headRefOid;
   publish();
   stages.observeHead(url, pr.headRefOid, tick);
   assert((await assignReview()).ok);
   assert(!(await assignReview({ state: 'pending', ref, receipt: accepted.receipt })).ok);
   const beforeNewHead = held().length;
   await runSweep();
   assert.equal(held().length, beforeNewHead + 1, 'An old receipt must not silence a new head');
   evidence.newHeadWithOldReceiptWakes = 1;
   const freshDelivery = await invokeOperation(app.sessionManager.getOperationRegistry(), 'work.send', {
     todoId: todo.id, ref, from: root, message: 'Review the revised synthetic change',
   }, { source: 'internal', role: 'neo', sessionId: root });
   assert.equal(freshDelivery.kind, 'completed');
   const fresh = await waitDelivery('Review the revised synthetic change');
   assert((await assignReview({ state: 'pending', ref, receipt: fresh.receipt })).ok);
   await runSweep();
   assert.equal(held().length, beforeNewHead + 1, 'A fresh accepted handoff covers only the new head');
   evidence.newHeadWithFreshReceiptWakes = 0;
   assert.equal(mergeCalls().length, 0);
   assert.equal(store.getTodo(todo.id)?.state, 'doing');
   assert.equal(store.listQuestions('review-ask')[0].state, 'retired');
   assert.deepEqual(await rpc('pack.preferences.list', {}), preferences);
   evidence.mergeCommands = mergeCalls();
   evidence.savedPreferencesUnchanged = true;
   evidence.verified = true;
 } else if (linkedIssue) {
   const mirrorHome = linkedCrossRepo ? 'synthetic/mirror-a' : 'synthetic/merge';
   const store = new NeoAskTodoRepository(db);
   store.openMatter({ id: 'mirror-ask', projectId: null, sessionId: 'synthetic', originMessageId: null,
     title: 'Mirrored plan', request: 'Work', createdAt: 1 });
   store.addTodo('mirror-todo', 'mirror-ask', { title: 'Step', instruction: 'Work', named: null,
     doneWhen: 'Merged', check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } } }, 2, mirrorHome);
   db.prepare("UPDATE neo_todos SET state='doing' WHERE id='mirror-todo'").run();
   assert((await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/merge' },
     key: 'mirror_issues', value: !linkedCrossRepo })).ok);
   if (linkedCrossRepo) assert((await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: mirrorHome }, key: 'mirror_issues', value: true })).ok);
   const mirrors = new NeoTrackerMirrorRepository(db);
   const child = { ownerKind: 'todo' as const, ownerId: 'mirror-todo', tracker: 'github-issues',
     home: mirrorHome, ref: `${mirrorHome}#21`, parentRef: null, state: 'bound' as const, failures: 0, updatedAt: 3 };
   if (linkedNoRow) {
     db.prepare("UPDATE pack_coding_todos SET repo=NULL WHERE todo_id='mirror-todo'").run();
     assert.equal(pack.tracker!.enabled({ kind: 'todo', ask: store.getMatter('mirror-ask')!, todo: store.getTodo('mirror-todo')! }), false);
     publish({ labels: [[]] });
     await runSweep();
     assert.equal(mergeCalls().length, 1);
     evidence.noMirrorFailOpenMergeCount = 1;
     evidence.mergeCommands = mergeCalls();
     evidence.executorActivated = true;
     evidence.verified = true;
   } else {
     mirrors.put(child);
     mirrors.put({ ...child, ownerKind: 'ask', ownerId: 'mirror-ask', ref: `${mirrorHome}#20` });
     publish({ labels: [[{ name: 'human-merge' }]] });
     await runSweep();
     await runSweep();
     assert.equal(mergeCalls().length, 0);
     assert(notices.some((text) => text.includes('requires human sign-off')));
     evidence.humanSignoffWakePreserved = true;
     publish({ labels: [[]] });
     await runSweep();
     assert.equal(mergeCalls().length, 0);
     assert.deepEqual(await ledger.write('daemonMerge', { kind: 'list' }), []);
     pr.closingIssuesReferences = [{ url: 'https://github.com/other/repo/issues/21' }];
     publish({ labels: [[]] });
     await runSweep();
     assert.equal(mergeCalls().length, 0);
     mirrors.put({ ...child, state: 'closed' });
     const check = await pack.todos!.check(store.getTodo('mirror-todo')!);
     assert.equal(check?.done, false);
     assert.equal(store.getTodo('mirror-todo')?.state, 'doing');
     pr.closingIssuesReferences = [{ url: `https://github.com/${mirrorHome}/issues/20` }];
     publish({ labels: [[]] });
     await runSweep();
     assert.equal(mergeCalls().length, 1);
     assert(mergeCalls()[0].includes(head));
     await runSweep();
     assert.equal(mergeCalls().length, 1);
     evidence.noClosingReferenceMergeCount = 0;
     evidence.foreignIssueMergeCount = 0;
     evidence.earlyClosedIssueTodoState = 'doing';
     evidence.parentClosingReferenceMergeCount = 1;
     evidence.crossRepositoryMirrorHome = linkedCrossRepo;
     evidence.executorActivated = true;
     evidence.mergeCommands = mergeCalls();
     evidence.verified = true;
   }
 } else if(stoppedReady){
 seedPrOwner(db,'synthetic/merge',{adapter:'codex-desktop',id:'fixture-owner'});
 const messages=()=>db.prepare("SELECT payload FROM job_queue WHERE queue='mailbox' ORDER BY id").all().map((row:{payload:string})=>JSON.parse(row.payload));const readyMessages=()=>messages().filter(job=>String(job.message.message.content).includes('Fresh merge gates now pass'));
 await seedStoppedBudget();publish({labels:[[]],pr:{...pr,mergeStateStatus:'BLOCKED'},zeroRequired:true});await runSweep();assert.equal(messages().filter(job=>String(job.message.message.content).includes('3 failed attempts')).length,1);assert.equal(readyMessages().length,0);
 publish({labels:[[]],ciReady:true,fail:'/reviews'});await runSweep();assert.equal(readyMessages().length,0);
 publish({labels:[[]],ciReady:true});await runSweep();await makePack().sweep!(tick+=61_000);assert.equal(ledger.list()[0].state,'approved_green');assert.equal(mergeCalls().length,0);assert.equal(ownerMessages.length,0,'Daemon mode must not tell a worker to merge manually');assert.equal(readyMessages().length,1,'A stopped head that becomes green must wake Neo once');assert(String(readyMessages()[0].message.message.content).includes('neo.coding.merge.retry'));assert.equal((await ledger.write('daemonMerge',{kind:'failures',url,head}))[0].failures,3);
 const op=pack.operations!.find(op=>op.name==='neo.coding.merge.retry')!;assert.equal((await op.execute({url,head},{role:'neo'} as never)).accepted,true);await runSweep();await runSweep();assert.equal(mergeCalls().length,1);assert.equal(readyMessages().length,1);
 evidence.stoppedGreenCue=readyMessages();evidence.noManualOwnerInstruction=true;evidence.readyCiMergedOnce=true;evidence.verified=true;
 }else if(ciRetry){
 const stoppedReports=()=>db.prepare("SELECT payload FROM job_queue WHERE queue='mailbox' ORDER BY id").all().map((row:{payload:string})=>JSON.parse(row.payload)).filter(job=>String(job.message.message.content).includes('3 failed attempts'));
 await seedStoppedBudget();
 await runSweep();assert.equal(stoppedReports().length,1);
 const historical=db.prepare('SELECT * FROM pack_coding_daemon_merge_failures ORDER BY started_at').all();assert.equal(historical.length,3);
 const retry=pack.operations!.find(op=>op.name==='neo.coding.merge.retry');assert(retry,'Neo must have a gated path to accept a stopped report');
 const input={url,head};const callsBefore=readFileSync(join(run,'evidence/gh.jsonl'),'utf8');assert.equal((await retry.execute(input,{role:'worker'} as never)).accepted,false);assert.equal(readFileSync(join(run,'evidence/gh.jsonl'),'utf8'),callsBefore);
 assert.equal((await retry.execute({url,head:'b'.repeat(40)},{role:'neo'} as never)).accepted,false);
 publish({labels:[[]],pr:{...pr,headRefOid:'b'.repeat(40)},reviews:[[{...review,commit_id:'b'.repeat(40)}]]});const moved=await retry.execute(input,{role:'neo'} as never);assert.equal(moved.accepted,false);assert(moved.reason?.includes('head_changed'));
 for(const extra of [{pr:{...pr,mergeStateStatus:'BLOCKED'},zeroRequired:true},{labels:[[{name:'human-merge'}]]},{fail:'/reviews'}]){publish({labels:[[]],...extra});assert.equal((await retry.execute(input,{role:'neo'} as never)).accepted,false);assert.equal((await ledger.write('daemonMerge',{kind:'failures',url,head}))[0].failures,3);}
 publish({labels:[[]]});assert.equal((await retry.execute(input,{role:'neo'} as never)).accepted,true);assert.deepEqual(await ledger.write('daemonMerge',{kind:'failures',url,head}),[]);assert.deepEqual(db.prepare('SELECT * FROM pack_coding_daemon_merge_failures ORDER BY started_at').all(),historical);
 const afterRetry=readFileSync(join(run,'evidence/gh.jsonl'),'utf8');assert.equal((await retry.execute(input,{role:'neo'} as never)).accepted,false);assert.equal(readFileSync(join(run,'evidence/gh.jsonl'),'utf8'),afterRetry);
 rejectSignoff=false;publish({labels:[[]],mergeFailed:true});await runSweep();await runSweep();await runSweep();await runSweep();assert.equal(mergeCalls().length,3);assert.equal(stoppedReports().length,2,'Neo must receive both stopped-budget reports');
 publish({labels:[[]]});assert.equal((await retry.execute(input,{role:'neo'} as never)).accepted,true);await runSweep();await runSweep();assert.equal(mergeCalls().length,4);assert.equal(notices.filter(text=>text.includes('Merge confirmed:')).length,1);const allFailures=db.prepare('SELECT * FROM pack_coding_daemon_merge_failures ORDER BY started_at').all();assert.equal(allFailures.length,6);assert.deepEqual(allFailures.slice(0,3),historical);
 evidence.newStoppedEpisodeNotified=true;evidence.neoStoppedReports=stoppedReports();
 evidence.stoppedReportRetryFreshGated=true;evidence.historicalFailuresPreserved=true;evidence.readyCiMergedOnce=true;evidence.mergeCommands=mergeCalls();evidence.verified=true;
 }else if(ciStartup||ciRace){
 rejectSignoff=false;
 const requiredDiagnostic=process.argv.includes('ci-startup-queued')?"no required checks reported on the 'refactor/space-optional-rpc' branch":"no required checks reported on the 'codex/neo-peer-message' branch";
 const mergeError='X Pull request is not mergeable: the base branch policy prohibits the merge.';
 if(ciRace){publish({labels:[[]],pendingAfterMerge:true,mergeError});await runSweep();assert.equal(mergeCalls().length,1);assert.deepEqual(await ledger.write('daemonMerge',{kind:'failures',url,head}),[],'A newly pending CI race must not consume a failure');}
 else publish({labels:[[]],pr:{...pr,mergeStateStatus:'BLOCKED'},zeroRequired:true,requiredDiagnostic,mergeFailed:true,mergeError});
 for(let i=0;i<4;i++)await makePack().sweep!(tick+=61_000);
 assert.equal(mergeCalls().length,ciRace?1:0,'Queued/in-progress CI must not issue a merge');assert.deepEqual(await ledger.write('daemonMerge',{kind:'failures',url,head}),[]);assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);assert(!notices.some(text=>text.includes('3 failed attempts')));
 publish({labels:[[]],ciReady:true});await runSweep();await runSweep();
 assert.equal(mergeCalls().length,ciRace?2:1);assert.equal(notices.filter(text=>text.includes('Merge confirmed:')).length,1);assert.deepEqual(await ledger.write('daemonMerge',{kind:'failures',url,head}),[]);
 evidence.pendingCiDidNotChargeBudget=true;evidence.readyCiMergedOnce=true;evidence.requiredDiagnostic=requiredDiagnostic;evidence.race=ciRace;evidence.mergeCommands=mergeCalls();evidence.verified=true;
 }else if(largeFiles){
 const pages=[allPaths.slice(0,100),allPaths.slice(100)].map(page=>page.map(filename=>({filename})));
 rejectSignoff=false;
 for(const extra of [{files:pages,pageBase:'e'.repeat(40)},{files:pages,pr:{...pr,mergeStateStatus:'UNSTABLE'}},{files:pages,finalBase:'e'.repeat(40)},{files:[pages[0],pages[0].slice(0,71)]},{files:[pages[0]]},{files:[null]},{files:pages,fail:'CodingMergeFiles'},{files:[pages[0],pages[1].map((file,i)=>i===70?{filename:'docs/design/requires-signoff.md'}:file)]}]){
 publish({labels:[[]],...extra});await runSweep();assert.equal(mergeCalls().length,0);
 }
 assert.equal(ledger.list()[0].state,'waiting_human');
 publish({labels:[[]],files:pages});tick+=600_000;await runSweep();await runSweep();
 assert.deepEqual(mergeCalls(),[['pr','merge',url,'--squash','--match-head-commit',head]]);
 assert.equal(notices.filter(text=>text.includes('Merge confirmed:')).length,1);
 assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);
 evidence.completeFileScope=171;evidence.movedBaseAndDuplicatePagesHeld=true;evidence.unsettledCommitStatusHeld=true;evidence.incompleteMalformedAndFailedReadsHeld=true;evidence.protectedLastPageHeld=true;evidence.savedPreferencesUnchanged=true;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;
 }else if(ownerCi){
 publish({labels:[[]]});rejectSignoff=false;
 for(const[key,value]of Object.entries({mergeBy:'owner',mergePolicy:'ci_only'}))assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key,value})).ok);
 await runSweep();await runSweep();
 assert.deepEqual(mergeCalls(),[]);assert(!holds.some(text=>text.includes('merge_by_owner')));
 const reads=readFileSync(join(run,'evidence/gh.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));assert.equal(reads.length,2);assert(reads.every(args=>args[0]==='pr'&&args[1]==='checks'));evidence.ownerChecksOnly=true;
 assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);
 evidence.ownerExecutionNoDaemonAttempt=true;evidence.verified=true;
 }else if(humanDefault){
 publish({labels:[[]],emptyChecks:true});rejectSignoff=false;
 assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'mergePolicy',value:'ci_only'})).ok);
 if(humanOwner){
 assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'mergeBy',value:'owner'})).ok);
 seedPrOwner(db,'synthetic/merge',{adapter:'hyperneo',id:'fixture-owner'});
 }
 if(humanUnconfigured)db.prepare("DELETE FROM neo_pack_preferences WHERE pack='coding' AND scope_kind='repo' AND scope_key='synthetic/merge' AND key IN ('mergeBy','mergePolicy','reviewBot')").run();
 preferences=await rpc('pack.preferences.list',{});
 const page=()=>hub.request<{ok:boolean;items:{fullText:string}[]}>('operation.invoke',{name:'neo.publication.read',input:{conversationId:conversation}});
 await runSweep();
 assert.equal(mergeCalls().length,0,'No checks and no bot must not daemon-merge');
 assert.equal((await page()).items.length,0,'Failed delivery must remain retryable');
 humanDelivery=true;measureHandoff=true;
 const handoffStart=performance.now();
 await makePack().sweep!(tick+=61_000);
 const handoffMs=performance.now()-handoffStart;
 measureHandoff=false;
 const visible=await page();assert(visible.ok);assert.equal(visible.items.length,1);
 assert(visible.items[0].fullText.includes(url)&&visible.items[0].fullText.includes('manual merge'));
 assert.equal(ledger.list()[0].state,'waiting_human');
 if(process.argv.includes('handoff-worker')){
 console.log({conversationReads,handoffMs,visibleNotices:visible.items.length});
 assert.equal(conversationReads,0,'Merge notices must resolve the conversation off main');
 }
 const settledReadCount=readFileSync(join(run,'evidence/gh.jsonl'),'utf8').trim().split('\n').filter(Boolean).length,settledStateSince=ledger.list()[0].stateSince;
 await runSweep();assert.equal((await page()).items.length,1);assert.equal(humanNotices.length,1);
 if(humanWaiting||humanSibling)assert.equal(ledger.list()[0].stateSince,settledStateSince,'A settled handoff must not flap through reconcile');else assert.equal(readFileSync(join(run,'evidence/gh.jsonl'),'utf8').trim().split('\n').filter(Boolean).length,settledReadCount,'Settled handoffs must make no more GitHub calls');
 const conflicting=await publishCodingHumanMerge({gateway:app!.db.gateway,notify:()=>{throw new Error('A conflicting notice must not notify again');}},`coding-no-checks:${url}:${head}`,'Changed wording for the same already-delivered handoff');
 assert.equal(conflicting,false);assert.deepEqual((await page()).items,visible.items);
 await makePack().sweep!(tick+=61_000);assert.deepEqual((await page()).items,visible.items);assert.equal(humanNotices.length,1);evidence.wordingConflictPreservesDeliveredNotice=true;
 assert.equal(readFileSync(join(run,'evidence/gh.jsonl'),'utf8').trim().split('\n').filter(Boolean).length,settledReadCount);evidence.settledHandoffNoGithubReads=true;evidence.stableHumanStateSince=true;
 if(humanNewHead){
 pr.headRefOid='b'.repeat(40);publish({labels:[[]],emptyChecks:true});await runSweep();assert.equal((await page()).items.length,2);assert((await page()).items[1].fullText.includes(pr.headRefOid));const nextReads=readFileSync(join(run,'evidence/gh.jsonl'),'utf8');assert(nextReads.trim().split('\n').length>settledReadCount);await makePack().sweep!(tick+=61_000);assert.equal(readFileSync(join(run,'evidence/gh.jsonl'),'utf8'),nextReads);pr.headRefOid=head;publish({labels:[[]],emptyChecks:true});evidence.newHeadGetsOwnHandoff=true;
 }
 assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);
 assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'global',key:''},key:'allowNoChecksMerge',value:true})).ok);
 await runSweep();assert.equal(mergeCalls().length,0,'A global opt-in must not authorize this repo');
 assert.equal(ledger.policy('synthetic/merge').allowNoChecksMerge,false);
 for(const[key,value]of Object.entries({mergeBy:'daemon',mergePolicy:'ci_only',allowNoChecksMerge:true}))assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key,value})).ok);
 await runSweep();await runSweep();
 assert.equal(mergeCalls().length,1,'An explicit repo opt-in restores one daemon merge');
 assert.equal((await page()).items.length,humanNewHead?2:1);
 evidence.publicHumanNotice=visible.items[0];evidence.failedDeliveryRecovered=true;evidence.noOwner=!humanOwner;evidence.ownerExecution=humanOwner;evidence.unconfigured=humanUnconfigured;evidence.noDuplicateNotice=true;evidence.globalOptInIgnored=true;evidence.repoOptInMerged=true;evidence.mergeCommands=mergeCalls();evidence.verified=true;
 }else if(zeroRequired){
 rejectSignoff=false;
 if(noChecks){
  assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'allowNoChecksMerge',value:false})).ok);
  for(const code of [502,504]){
   publish({labels:[[]],checksError:'gh: HTTP '+code});
   await runSweep();assert.equal(mergeCalls().length,0);
   assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);
   assert(holds.some(text=>text.includes('required_checks: gh: HTTP '+code)));
  }
  evidence.httpFailuresHeld=true;
  for(const requiredDiagnostic of ["no checks reported on the 'fixture' branch","no required checks reported on the 'fixture' branch"]){
   publish({labels:[[]],zeroRequired:true,requiredDiagnostic});
   tick+=600_000;
   await runSweep();await runSweep();
   assert.equal(mergeCalls().length,0,'An empty check rollup must hold regardless of the CLI diagnostic: '+requiredDiagnostic);
   assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);
  }
  evidence.mergesBeforeOptIn=mergeCalls().length;
  assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'allowNoChecksMerge',value:true})).ok);
  preferences=await rpc('pack.preferences.list',{});
 }
 publish({labels:[[]],zeroRequired:true,noChecks});
 await runSweep();await runSweep();
 assert.deepEqual(mergeCalls(),[['pr','merge',url,'--squash','--match-head-commit',head]]);
 assert.equal(notices.filter(text=>text.includes('Merge confirmed:')).length,1);
 const receipt=db.prepare('SELECT head,actor,merge_commit FROM pack_coding_daemon_merges').all();
 assert.deepEqual(receipt.map(row=>({...row})),[{head,actor:'daemon:coding-sweep',merge_commit:'c'.repeat(40)}]);
 assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);
 evidence.ledgerApprovalPending=pendingLedger;evidence.noChecksDiagnostic=noChecks;evidence.zeroRequiredChecksRead=true;evidence.receipt=receipt;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;
 }else if(limitGone){publish({labels:[[]],mergeFailed:true});rejectSignoff=false;deliver=false;await runSweep();await runSweep();await runSweep();assert.equal(mergeCalls().length,3);assert.deepEqual(notices,[]);terminal=true;pr.state='CLOSED';publish({labels:[[]],mergeFailed:true});assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'mergeBy',value:'owner'})).ok);ledgerFails=true;deliver=true;tick-=300_000;await runSweep();await runSweep();assert.equal(ledger.pollContext('synthetic/merge').health?.reason,'complete');assert.equal(ledger.list()[0].closedAt,null);assert.deepEqual(notices,[],'Complete health kept from a later clock must not send the stopped report');evidence.keptHealthHeldReport=true;tick+=300_000;await runSweep();await runSweep();assert.equal(ledger.pollContext('synthetic/merge').health?.reason,'failed');assert.equal(ledger.list()[0].closedAt,null);assert.deepEqual(notices,[],'A stale open row behind a failed ledger read must not send the stopped report');evidence.staleOpenRowHeldReport=true;ledgerFails=false;await makePack().sweep!(tick+=61_000);await runSweep();assert.equal(mergeCalls().length,3);assert.deepEqual(notices,[],'A stopped budget of a closed pull request is no longer told');evidence.executorActivated=true;evidence.closedPrLimitNoticeRetired=true;evidence.mergeCommands=mergeCalls();evidence.verified=true;}else if(external){publish({labels:[[]],mergeFailed:true});rejectSignoff=false;seedPrOwner(db,'synthetic/merge',{adapter:'hyperneo',id:'fixture-owner'});await runSweep();assert.equal(mergeCalls().length,1);assert((await new CodingPrEventRepository(db).routeLater({repo:'synthetic/merge',number:7})).owner);terminal=true;pr.state='MERGED';pr.mergeCommit={oid:'c'.repeat(40)};publish({labels:[[]]});await runSweep();await runSweep();assert.equal(mergeCalls().length,1);assert.equal(notices.filter(text=>text.includes('was merged on head')).length,1);evidence.executorActivated=true;evidence.externalMergeOwnerNotified=true;evidence.noRepeatMerge=true;evidence.mergeCommands=mergeCalls();evidence.verified=true;}else if(uncertain){publish({labels:[[]],uncertain:true});rejectSignoff=false;await runSweep();assert.equal(mergeCalls().length,1);assert.equal((await ledger.write('daemonMerge',{kind:'list'})).length,1);assert.deepEqual(await ledger.write('daemonMerge',{kind:'failures',url,head}),[]);const recovered=snapshot();delete recovered.fail;delete recovered.uncertain;writeFileSync(join(run,'fixture.json'),JSON.stringify(recovered));await makePack().sweep!(tick+=61_000);await runSweep();assert.equal(mergeCalls().length,1);assert.equal(notices.filter(text=>text.includes('Merge confirmed:')).length,1);assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);evidence.failedReplyUnreadableReceiptRetained=true;evidence.confirmedOnceAfterReadRecovery=true;evidence.noRepeatMerge=true;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;}else if(reopen){rejectSignoff=false;terminal=true;pr.state='CLOSED';publish({labels:[[]]});await ledger.write('daemonMerge',{kind:'begin',url,head,actor:'daemon:coding-sweep',at:tick-61_000});
 const heldNotices=()=>notices.filter(text=>text.includes('Daemon merge held:')&&text.includes('no longer open'));
 await runSweep();await runSweep();assert.equal(heldNotices().length,1,'An unconfirmed merge of a closed pull request is told once');assert(!heldNotices()[0].includes('receipt'));assert.equal(mergeCalls().length,0);
 assert.deepEqual(db.prepare('SELECT count(*) AS n FROM pack_coding_daemon_merges').get(),{n:0});evidence.closedUnconfirmedToldOnce=heldNotices();evidence.receiptReleased=true;
 terminal=false;pr.state='OPEN';publish({labels:[[]]});await runSweep();await runSweep();await runSweep();
 assert.deepEqual(mergeCalls(),[['pr','merge',url,'--squash','--match-head-commit',head]]);assert.equal(notices.filter(text=>text.includes('Merge confirmed:')).length,1);assert.equal(heldNotices().length,1);
 assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);evidence.reopenedSameHeadMergedOnce=true;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;}else if(legacy){publish({labels:[[]]});rejectSignoff=false;await ledger.write('daemonMerge',{kind:'begin',url,head,actor:'daemon:previous-build',at:tick-61_000});await runSweep();assert.equal(mergeCalls().length,1);assert.equal((await ledger.write('daemonMerge',{kind:'failures',url,head}))[0].failures,1);assert(notices.some(text=>text.includes('Merge confirmed:')));await runSweep();assert.equal(mergeCalls().length,1);assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);evidence.legacyOpenReceiptRecovered=true;evidence.noManualUnstickRequired=true;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;}else if(retry){publish({labels:[[]],mergeFailed:true,failOnce:true});rejectSignoff=false;await runSweep();assert.equal(mergeCalls().length,1);await makePack().sweep!(tick+=61_000);assert.equal(mergeCalls().length,2);await makePack().sweep!(tick+=61_000);assert.equal(mergeCalls().length,2);assert.equal(notices.filter(text=>text.includes('Merge confirmed:')).length,1);assert(holds.some(text=>text.includes(url)&&text.includes('Required check still settling')));assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);evidence.firstFailureRetried=true;evidence.packRecreationPreservedRetry=true;evidence.confirmedOnce=true;evidence.perPrHolds=holds;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;}else if(rateLimited){const reset=Math.ceil(Date.now()/1000)+62;publish({labels:[[]],mergeFailed:true,mergeError:'GraphQL: API rate limit exceeded for user ID 1.',rateReset:reset});rejectSignoff=false;await runSweep();assert.equal(mergeCalls().length,1);await runSweep();assert.equal(mergeCalls().length,1,'A rate-limited merge must wait for the reset');assert.deepEqual(await ledger.write('daemonMerge',{kind:'failures',url,head}),[]);assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);assert(readFileSync(join(run,'evidence/gh.jsonl'),'utf8').includes('/rate_limit'));publish({labels:[[]]});await new Promise(done=>setTimeout(done,reset*1000-Date.now()+1000));await runSweep();assert.equal(mergeCalls().length,2);assert.equal(notices.filter(text=>text.includes('Merge confirmed:')).length,1);assert.deepEqual(await ledger.write('daemonMerge',{kind:'failures',url,head}),[]);assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);evidence.rateLimitedMergeHeldUntilReset=true;evidence.noAttemptSpent=true;evidence.mergedOnceAfterReset=true;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;}else if(isolated){publish({labels:[[]],fail:'/labels',sibling:true});rejectSignoff=false;await runSweep();assert.equal(mergeCalls().length,1);assert.equal(mergeCalls()[0][2],url.replace('/7','/8'));assert(notices.some(text=>text.includes('Merge confirmed: '+url.replace('/7','/8'))));assert(!notices.some(text=>text.includes('Merge confirmed: '+url+' ')));await runSweep();assert.equal(mergeCalls().length,1);assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);assert(holds.some(text=>text.includes(url)&&text.includes('labels:')));evidence.executorActivated=true;evidence.perPrHolds=holds;evidence.unreadableFirstPrHeld=true;evidence.readableSiblingMerged=true;evidence.repeatedSweepDidNotMergeTwice=true;evidence.savedPreferencesUnchanged=true;evidence.mergeCommands=mergeCalls();evidence.verified=true;}else if(failed){publish({labels:[[]],mergeFailed:true});deliver=false;await runSweep();await makePack().sweep!(tick+=61_000);await runSweep();assert.equal(mergeCalls().length,3);assert.deepEqual(notices,[]);assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);deliver=true;await makePack().sweep!(tick+=61_000);assert.equal(mergeCalls().length,3);assert(notices.some(text=>text.includes('3 failed attempts')&&text.includes(url)&&text.includes(head)&&text.includes('Required check still settling')));assert.equal((await ledger.write('daemonMerge',{kind:'failures',url,head}))[0].failures,3);assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);evidence.retryLimitSurvivesPackRecreation=true;evidence.retryLimitSurfacesErrorToNeo=true;evidence.failedAttemptReceiptReleased=true;evidence.executorActivated=true;evidence.mergeSucceeded=false;evidence.savedPreferencesUnchanged=true;evidence.mergeCommands=mergeCalls();evidence.verified=true;}else if(revoke){publish({labels:[[]],revoke:{port:app.server.port}});await runSweep();assert.equal(ledger.policy('synthetic/merge').mergeBy,'owner');assert.equal(mergeCalls().length,0);evidence.policyRevokedByRpcDuringGithubRead=true;evidence.mergeCommands=mergeCalls();evidence.verified=true;}else if(late){publish({labels:[[]],lateLabel:true});rejectSignoff=false;await runSweep();assert.equal(mergeCalls().length,0);assert.equal((await ledger.write('daemonMerge',{kind:'list'})).length,0);assert(notices.some(text=>text.includes('sign-off')));const label=pack.operations!.find(op=>op.name==='neo.coding.merge.human')!;assert.deepEqual(await label.execute({url,enabled:false},{role:'neo'} as never),{accepted:true});await runSweep();assert.equal(mergeCalls().length,1);assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);evidence.lateHumanLabelHeld=true;evidence.labelRemovalResumedSameHead=true;evidence.savedPreferencesUnchanged=true;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;}else{
 await runSweep();assert.equal(mergeCalls().length,0);assert.equal(rejectSignoff,false);assert(!notices.some(text=>text.includes('sign-off')));await runSweep();assert(notices.some(text=>text.includes('sign-off')));evidence.laterPageHumanLabelHeld=true;evidence.signoffDeliveryFailureRetried=true;
 publish({labels:[[]]});assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'mergePolicy',value:'human'})).ok);const humanPreferences=await rpc('pack.preferences.list',{}),beforeHuman=notices.length;await runSweep();assert.equal(ledger.list()[0].state,'waiting_human');assert(notices.length>beforeHuman);assert.equal(mergeCalls().length,0);assert.deepEqual(await rpc('pack.preferences.list',{}),humanPreferences);evidence.humanPolicySurfaced=true;assert((await rpc('pack.preferences.set',{pack:'coding',scope:{kind:'repo',key:'synthetic/merge'},key:'mergePolicy',value:'review_bot'})).ok);preferences=await rpc('pack.preferences.list',{});
 for(const fail of ['/labels','/reviews','checks','graphql','view']){publish({fail,labels:[[]]});await runSweep();assert.equal(mergeCalls().length,0);assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);}evidence.readFailuresHeld=true;
 publish({labels:[[]],finalHead:'b'.repeat(40)});await runSweep();assert.equal(mergeCalls().length,0);evidence.movedHeadHeld=true;
 publish({labels:[[]]});deliver=false;await runSweep();assert.equal(mergeCalls().length,1);const receipt=(await ledger.write('daemonMerge',{kind:'list'}))[0];assert.equal(receipt.head,head);assert.equal(receipt.actor,'daemon:coding-sweep');assert.equal(receipt.mergeCommit,'c'.repeat(40));evidence.receipt=receipt;
 deliver=true;await runSweep();await runSweep();assert.equal(mergeCalls().length,1);assert.deepEqual(await ledger.write('daemonMerge',{kind:'list'}),[]);assert(notices.some(text=>text.includes(head)&&text.includes('Merge confirmed:')));evidence.notificationRetriedWithoutDuplicateMerge=true;
 const label=pack.operations!.find(op=>op.name==='neo.coding.merge.human')!;
 assert.deepEqual(await label.execute({url,enabled:true},{role:'neo'} as never),{accepted:true});assert.deepEqual(snapshot().labels,[[{name:'human-merge'}]]);const beforeLabel=readFileSync(join(run,'evidence/gh.jsonl'),'utf8');const deniedLabel=await hub.request<{accepted:boolean}>('operation.invoke',{name:label.name,input:{url,enabled:false}});assert.equal(deniedLabel.accepted,false);assert.equal(readFileSync(join(run,'evidence/gh.jsonl'),'utf8'),beforeLabel);assert.deepEqual(snapshot().labels,[[{name:'human-merge'}]]);evidence.unauthorizedHumanLabelRefused=true;
 assert.deepEqual(await label.execute({url,enabled:false},{role:'neo'} as never),{accepted:true});assert.deepEqual(snapshot().labels,[[]]);evidence.explicitHumanIntentLabelTool=true;
 assert.deepEqual(await rpc('pack.preferences.list',{}),preferences);assert.equal(pack.preferences!.mergeBy.default,'owner');evidence.savedPreferencesUnchanged=true;assert(mergeCalls().every(args=>args[2]===url));evidence.host=host;evidence.mergeCommands=mergeCalls();evidence.executorActivated=true;evidence.verified=true;
 }
 } finally {
   unsubscribe();
   const port = app?.server.port;
   await transport?.close();
   await neo?.dispose();
   await app?.cleanup();
   globalThis.fetch = network;
   if (planSignoff && port) {
     const closed = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } })
       .then((socket) => { socket.end(); return false; }, () => true);
     assert(closed, 'the isolated daemon must release its port');
     evidence.listenerClosed = closed;
   }
   evidence.resourcesStopped = true;
   writeFileSync(join(run, 'evidence/coding-daemon-merge-sweep.json'), JSON.stringify(evidence, null, 2));
 }
console.log(JSON.stringify(evidence));
