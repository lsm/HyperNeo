import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mock } from 'bun:test';
import type { Session } from '@hyperneo/shared';
const [phase,directory]=process.argv.slice(2),run=resolve(directory);
const consumerMode=phase==='consumer'||phase==='consumed-consumer';
assert.equal(process.env.NODE_ENV,'test');assert.equal(process.env.HOME,join(run,'home'));assert.equal(process.env.HYPERNEO_DATA_DIR,join(run,'data'));
for(const name of ['workspace','bin','evidence'])mkdirSync(join(run,name),{recursive:true});
writeFileSync(join(run,'bin/gh'),'#!/bin/sh\nexit 1\n',{mode:0o700});
const sdk=await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
const failures:Record<string,string>={'consumed-validation':'400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}','consumed-provider':'503 service unavailable','consumed-order':'503 service unavailable','consumed-order-shared':'Synthetic unknown failure after start 9093','consumed-handoff':'API Error: 429 rate_limit_error: too many requests',startup:'SDK startup timeout - query aborted',auth:'401 Claude authentication failed',transient:'ECONNRESET connection closed',provider:'503 service unavailable',resume:'No message found with message.uuid of: synthetic',deadline:'Query preparation timed out'};
const attempts:number[]=[],failure=failures[phase]??'Synthetic unknown query start failure 9093';const hollowResults:number[]=[];let healthy=phase==='hollow'||phase==='large'||phase==='scoped',finish=()=>{};
const fed:string[]=[];let scopedCount=0,releaseParent=()=>{},armCompaction=()=>{};const recipientStarts:number[]=[];
mock.module('@anthropic-ai/claude-agent-sdk',()=>({...sdk,query:({prompt,options}:{prompt:AsyncIterable<unknown>|string;options?:{cwd?:string}})=>{
 const recipient=consumerMode&&options?.cwd===join(run,'neo-workspace');
 if(typeof prompt!=='string'){
  if(recipient)recipientStarts.push(Date.now());
  else{attempts.push(Date.now());if(phase==='scoped'&&attempts.length===1)throw new Error(failure);if(!healthy&&!phase.startsWith('consumed'))throw new Error(failure);}
 }
 let endQuery=()=>{};const ended=new Promise<void>(resolve=>{endQuery=resolve;finish=resolve;});
 return {async *[Symbol.asyncIterator](){
  if(typeof prompt==='string'){yield {type:'assistant',message:{role:'assistant',content:[{type:'text',text:'Synthetic title'}]}};return;}
  const feed=prompt[Symbol.asyncIterator]();const first=await feed.next();let nextInput=feed.next();void nextInput.catch(()=>{});
  if(!recipient&&phase.startsWith('consumed')&&phase!=='consumed-init'&&!healthy&&phase!=='consumed-order-shared'&&(phase!=='consumed-order'||attempts.length===1))throw new Error(failure);
  if(phase.startsWith('consumed-order')&&attempts.length>(phase==='consumed-order-shared'?2:1)){for(const read of [first,await nextInput])fed.push(JSON.stringify((read.value as {message:{content:unknown}}).message.content));void feed.next().catch(()=>{});}
  yield {type:'system',subtype:'init',uuid:crypto.randomUUID(),session_id:crypto.randomUUID(),cwd:join(run,'workspace'),model:'claude-haiku-4-5-20251001',permissionMode:'default',apiKeySource:'user',claude_code_version:'synthetic',tools:[],skills:[],plugins:[],mcp_servers:[],slash_commands:[],output_style:'default'};
  if((phase==='consumed-init'&&!healthy)||(phase==='consumed-order-shared'&&attempts.length<3))throw new Error(failure);
  if(phase==='scoped'){
   const parentGate=new Promise<void>(resolve=>{releaseParent=resolve;});
   for(const [isError,parent,text] of [[true,'child','Synthetic child failure'],[false,'child','Synthetic child success'],[true,'child','401 Claude authentication failed'],[false,null,'Synthetic compact'],[true,null,'API Error: 429 rate_limit_error: too many requests']] as const){
    const compact=text==='Synthetic compact';if(compact)armCompaction();
    yield {type:'result',subtype:'success',uuid:crypto.randomUUID(),session_id:crypto.randomUUID(),parent_tool_use_id:parent,is_error:isError,result:text,duration_ms:1,duration_api_ms:1,num_turns:compact?0:1,total_cost_usd:0,usage:{input_tokens:compact?0:1,output_tokens:compact?0:1},modelUsage:{},permission_denials:[],...(text.startsWith('API Error: 429')?{api_error_status:429,terminal_reason:'blocking_limit'}:{})};scopedCount++;
   }
   await parentGate;
  }
  if(phase==='large'){
   for(let turn=0;turn<3;turn++)yield {type:'result',subtype:'error_during_execution',uuid:crypto.randomUUID(),session_id:crypto.randomUUID(),parent_tool_use_id:null,is_error:true,errors:['Synthetic huge error: '+ 'x'.repeat(100_000)],duration_ms:1,duration_api_ms:1,num_turns:1,total_cost_usd:0,usage:{input_tokens:0,output_tokens:0},modelUsage:{},permission_denials:[]};
   await ended;return;
  }
  if(phase==='hollow'){
   for(let turn=0;turn<6;turn++){
    hollowResults.push(Date.now());
    yield {type:'result',subtype:'success',uuid:crypto.randomUUID(),session_id:crypto.randomUUID(),parent_tool_use_id:null,origin:{kind:'task-notification'},is_error:false,result:'',duration_ms:1,duration_api_ms:1,num_turns:1,total_cost_usd:0,usage:{input_tokens:0,output_tokens:0},modelUsage:{},permission_denials:[]};
    yield {type:'system',subtype:'session_state_changed',state:'idle',uuid:crypto.randomUUID(),session_id:crypto.randomUUID()};
    if(turn<5){await nextInput;nextInput=feed.next();void nextInput.catch(()=>{});}
   }
   await ended;return;
  }
  yield {type:'result',subtype:'success',uuid:crypto.randomUUID(),session_id:crypto.randomUUID(),parent_tool_use_id:null,is_error:false,result:'Recovered synthetic reply',duration_ms:1,duration_api_ms:1,num_turns:1,total_cost_usd:0,usage:{input_tokens:1,output_tokens:1},modelUsage:{},permission_denials:[]};
  await ended;
 },close:()=>endQuery(),interrupt:async()=>endQuery(),supportedModels:async()=>[],supportedCommands:async()=>[],setMcpServers:async()=>({added:[],removed:[],errors:{}})};
}}));
const network=globalThis.fetch;globalThis.fetch=(()=>{throw new Error('External HTTP disabled');}) as typeof fetch;
const {createLocalSocket}=await import('../../../packages/daemon/src/lib/pairing/local-credential.ts');
const {createDaemonApp}=await import('../../../packages/daemon/src/app.ts');
const {getConfig}=await import('../../../packages/daemon/src/config.ts');
const {NeoRepository}=await import('../../../packages/daemon/src/storage/repositories/neo-repository.ts');
const {sdkMessageBodyAt}=await import('../../../packages/daemon/src/storage/repositories/sdk-message-body-read.ts');
const {ErrorCategory}=await import('../../../packages/daemon/src/lib/error-manager.ts');
const {MessageHub,WebSocketClientTransport}=await import('../../../packages/shared/src/mod.ts');
const app=await createDaemonApp({config:{...getConfig({port:0,host:'127.0.0.1',dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});assert.notEqual(app.server.port,8399);
const hub=new MessageHub({defaultSessionId:'global'}),transport=new WebSocketClientTransport({url:`ws://127.0.0.1:${app.server.port}/ws`,autoReconnect:false,createSocket:createLocalSocket});hub.registerTransport(transport);
const evidence:Record<string,unknown>={phase,passed:false,scriptedSdk:true,syntheticOnly:true};
const errors:{sessionId:string;error:string;details?:unknown}[]=[];const stopErrors=app.internalEventBus.subscribe('session.error',event=>{errors.push(event);},{subscriberName:'query-failure-governor-proof'});
const until=async(check:()=>boolean|Promise<boolean>,label:string,ms=20000)=>{const end=Date.now()+ms;while(!await check()){assert(Date.now()<end,label);await new Promise(done=>setTimeout(done,25));}};
try{
 await transport.initialize();
 const consumerRoot='neo:10000000-0000-4000-8000-000000009095';
 if(consumerMode){
  mkdirSync(join(run,'neo-workspace'),{recursive:true});
  await app.db.createSession({id:consumerRoot,title:'Synthetic Neo recipient',workspacePath:join(run,'neo-workspace'),status:'active',type:'general',createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),config:{queryMode:'manual',model:'haiku',provider:'anthropic'},metadata:{messageCount:0,totalTokens:0,inputTokens:0,outputTokens:0,totalCost:0,toolCallCount:0,titleGenerated:true,titleSetBy:'user'}});
  new NeoRepository(app.db.getDatabase()).reserveBinding({sessionId:consumerRoot,kind:'neo',projectId:null});
 }
 await hub.request('providers.create',{params:{providerId:'anthropic',displayName:'Synthetic only',kind:'built_in',authType:'api_key',isEnabled:true,isDefault:true,sortOrder:0},credentials:{apiKey:'synthetic-never-sent'}});
 const registry=await hub.request<{servers:{id:string}[]}>('mcp.registry.list',{});for(const server of registry.servers)await hub.request('mcp.registry.setEnabled',{id:server.id,enabled:false});
 const {sessionId}=await hub.request<{sessionId:string}>('session.create',{workspacePath:join(run,'workspace'),title:'Synthetic failure governor',config:{model:'haiku',provider:'anthropic',thinkingLevel:'off'}});
 if(consumerMode){
  const manager=app.sessionManager.getSession(sessionId)!.errorManager;
  for(let prior=0;prior<5;prior++)await manager.handleError(sessionId,failure,ErrorCategory.SYSTEM);
  evidence.throttleSaturated=true;
 }
 let releaseLate=()=>{},handoffs=0;
 if(phase==='scoped'){const agent=app.sessionManager.getSession(sessionId)!;agent.onResultLimitError=async()=>true;armCompaction=()=>agent.messageQueue.armInternalCompactionResultAttribution();}
 if(phase==='consumed-handoff'){const agent=app.sessionManager.getSession(sessionId)!;agent.onRateLimitExhausted=async()=>{handoffs++;return true;};}
 if(phase==='deadline'){
  const agent=app.sessionManager.getSession(sessionId)!;const options=await agent.optionsBuilder.build();
  agent.optionsBuilder.build=()=>new Promise(resolve=>{releaseLate=()=>resolve(options);});
  process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS='100';
 }
 await hub.request('message.send',{sessionId,content:'Synthetic fake-start regression'});
 const read=async()=>(await hub.request<{session:Session}>('session.get',{sessionId})).session;
 if(phase==='consumed-validation'){
  const rows=async()=>await hub.request<{sdkMessages:{type:string;is_error?:boolean;result?:string;message?:{content?:{type:string;text?:string}[]}}[]}>('message.sdkMessages',{sessionId});
  await until(async()=>(await rows()).sdkMessages.some(row=>row.type==='assistant'&&row.message?.content?.some(block=>block.text?.includes('**API Error (400)**')&&block.text.includes('prompt is too long'))),'validation finalizer did not preserve its actionable message');
  await new Promise(done=>setTimeout(done,2300));assert.equal(attempts.length,1);
  const prior=(await read()).metadata.queryFailureEpisode!;assert.equal(prior.failures,1);assert.equal(prior.failed,false);evidence.validationFinalizerPreserved=true;
  healthy=true;await hub.request('message.send',{sessionId,content:'Corrected synthetic valid request'});
  await until(async()=>(await rows()).sdkMessages.some(row=>row.type==='result'&&row.is_error===false&&row.result==='Recovered synthetic reply'),'corrected request did not recover without reset');
  await until(async()=>(await read()).metadata.queryFailureEpisode?.failures===0,'corrected request did not clear the episode');assert.equal((await read()).metadata.queryFailureEpisode?.id,prior.id);assert.equal(attempts.length,2);evidence.correctedWithoutReset=true;
 }else if(phase==='consumed-provider'){process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS='0';
  const state=()=>app.sessionManager.getSession(sessionId)!.stateManager.getState().status;
  await until(()=>attempts.length===4&&state()==='rate_limit_cooldown','retried prompt never reached the retry queries');
  assert.equal((await read()).metadata.queryFailureEpisode?.failures,0);evidence.attempts=[...attempts];evidence.retriesReceivedPrompt=true;
 }else if(phase.startsWith('consumed-order')){process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS='2000';
  const waiting=phase==='consumed-order-shared'?2:1;await until(()=>attempts.length===waiting,'the failing query never started');await new Promise(done=>setTimeout(done,500));
  await hub.request('message.send',{sessionId,content:'Synthetic follow-up sent during backoff'});assert.equal(attempts.length,waiting);
  await until(()=>fed.length===2,'the retry never read both prompts');evidence.fed=[...fed];
  assert(fed[0].includes('Synthetic fake-start regression')&&fed[1].includes('Synthetic follow-up sent during backoff'),`wrong order: ${fed.join(' ')}`);
 }else if(phase==='consumed-handoff'){
  await until(()=>handoffs===1,'the limit never reached the recovery handoff');await new Promise(done=>setTimeout(done,2300));
  assert.equal(handoffs,1);assert.equal(attempts.length,1);const episode=(await read()).metadata.queryFailureEpisode;assert.equal(episode?.failures,0);assert.equal(episode?.failed,false);evidence.acceptedHandoffPreserved=true;
 }else if(phase==='auth'){
  const state=()=>app.sessionManager.getSession(sessionId)!.stateManager.getState().status;
  const needsLogin=()=>app.db.providers.getNeedsLoginAt('anthropic');
  await until(()=>needsLogin()!==null&&state()==='rate_limit_cooldown','a rejected login did not hold the turn');
  await new Promise(done=>setTimeout(done,2200));assert.equal(attempts.length,1);assert.equal(state(),'rate_limit_cooldown');
  const held=(await read()).metadata.queryFailureEpisode!;assert.equal(held.failures,0);assert.equal(held.failed,false);
  const row=app.db.getDatabase().prepare('SELECT metadata FROM sessions WHERE id=?').get(sessionId) as {metadata:string};assert.deepEqual(JSON.parse(row.metadata).queryFailureEpisode,held);
  healthy=true;
  const provider=(await hub.request<{providers:{id:string;providerId:string}[]}>('providers.list',{})).providers.find(item=>item.providerId==='anthropic')!;
  await hub.request('providers.update',{id:provider.id,params:{},credentials:{apiKey:'synthetic-never-sent-2'}});
  await until(async()=>{const rows=await hub.request<{sdkMessages:{type:string;is_error?:boolean;result?:string}[]}>('message.sdkMessages',{sessionId});return rows.sdkMessages.some(item=>item.type==='result'&&item.is_error===false&&item.result==='Recovered synthetic reply');},'the saved credential did not resume the held prompt',60000);
  assert.equal(needsLogin(),null);assert.equal(attempts.length,2);evidence.heldForSignIn=true;evidence.resumedByCredential=true;
 }else if(phase==='provider'){
  await until(()=>errors.some(event=>event.sessionId===sessionId&&JSON.stringify(event).includes(failure)),'the exhausted backoff never published the provider error',25000);
  assert.equal(attempts.length,4);assert(attempts[1]-attempts[0]>=1950&&attempts[2]-attempts[1]>=3950&&attempts[3]-attempts[2]>=7950);
  const episode=(await read()).metadata.queryFailureEpisode!;assert.equal(episode.failures,0);assert.equal(episode.failed,false);
  healthy=true;
  await until(async()=>{const rows=await hub.request<{sdkMessages:{type:string;is_error?:boolean;result?:string}[]}>('message.sdkMessages',{sessionId});return rows.sdkMessages.some(item=>item.type==='result'&&item.is_error===false&&item.result==='Recovered synthetic reply');},'the undelivered prompt was not redelivered after the provider recovered');
  assert.equal(attempts.length,5);evidence.attempts=[...attempts];evidence.redeliveredAfterRecovery=true;
 }else if(phase==='scoped'){
  await until(()=>scopedCount===5,'scoped results incorrectly stopped the owning query');
  const prior=(await read()).metadata.queryFailureEpisode!;assert.equal(prior.failures,1);assert.equal(prior.failed,false);assert(prior.error.includes(failure));
  const rows=app.db.getDatabase().prepare("SELECT parent_tool_use_id,internal_compaction_turn,recovery_intercepted,recovery_billing_terminal FROM sdk_messages WHERE session_id=? AND message_type='result'").all(sessionId) as Record<string,unknown>[];
  assert.equal(rows.filter(row=>row.parent_tool_use_id==='child').length,3);assert(rows.some(row=>row.internal_compaction_turn===1));assert(rows.some(row=>row.recovery_intercepted===1&&row.recovery_billing_terminal===0));
  evidence.priorEpisode=prior;evidence.classifiedResults=rows;releaseParent();
  await until(async()=>(await read()).metadata.queryFailureEpisode?.failures===0,'real parent success did not reset the episode');evidence.recovered=(await read()).metadata.queryFailureEpisode;assert.equal(attempts.length,2);
 }else if(phase==='large'){
  await until(async()=>(await read()).metadata.queryFailureEpisode?.failed===true,'large result did not reach the cap');
  const episode=(await read()).metadata.queryFailureEpisode!;assert(episode.error.includes('Synthetic huge error'));assert(episode.error.length<=4096);
  await until(()=>errors.some(event=>(event.details as {metadata?:{queryFailureEpisode?:{failed:boolean}}})?.metadata?.queryFailureEpisode?.failed),'large result terminal event missing');
  const terminal=errors.find(event=>(event.details as {metadata?:{queryFailureEpisode?:{failed:boolean}}})?.metadata?.queryFailureEpisode?.failed)!;assert(((terminal.details as {metadata:{queryFailureEpisode:{error:string}}}).metadata.queryFailureEpisode.error).length<=4096);evidence.episode=episode;evidence.errorLength=episode.error.length;
 }else if(phase==='hollow'){
  evidence.hollowResults=hollowResults;evidence.errors=errors;
  await until(()=>errors.some(event=>JSON.stringify(event).includes('re-query budget exhausted')),'hollow recovery did not reach its existing exhaustion owner');
  assert.equal(hollowResults.length,6);assert(hollowResults[1]-hollowResults[0]>=450);
  const state=(await read()).metadata.queryFailureEpisode;assert.equal(state?.failures,0);assert.equal(state?.failed,false);
  evidence.hollowResults=hollowResults;evidence.escalation=errors.find(event=>JSON.stringify(event).includes('re-query budget exhausted'));evidence.episode=state;
  await new Promise(done=>setTimeout(done,1000));assert.equal(hollowResults.length,6);
 }else if(phase==='before'){
  await until(()=>attempts.length>=5,'baseline did not reproduce repeated fake failures',45000);
  const jobs=app.db.getDatabase().prepare("SELECT retry_count AS retryCount,json_extract(payload,'$.__parkCount') AS parks FROM job_queue WHERE queue='message_delivery' AND json_extract(payload,'$.sessionId')=?").all(sessionId) as {retryCount:number;parks:number}[];assert(jobs.some(job=>job.retryCount===0 && job.parks>=4));evidence.jobs=jobs;
  evidence.baselineReproduced=true;evidence.attempts=[...attempts];
 }else{
  await until(async()=>(await read()).metadata.queryFailureEpisode?.failed===true,'failure cap never became public');
  await until(()=>errors.some(event=>event.error.includes('Query stopped after 3 failures')),'terminal error was not published');
  const terminal=errors.find(event=>event.sessionId===sessionId && event.error.includes('Query stopped after 3 failures'))!;assert((terminal.details as {metadata:{queryFailureEpisode:{failed:boolean}}}).metadata.queryFailureEpisode.failed);evidence.terminalEvent=terminal;
  const failed=await read();assert.equal(failed.metadata.queryFailureEpisode?.failures,3);assert(failed.metadata.queryFailureEpisode?.error.includes(failure));assert.equal(attempts.length,phase==='deadline'?0:3);
  if(phase!=='deadline')assert(attempts[1]-attempts[0]>=950 && attempts[2]-attempts[1]>=1950);
  const beforeCount=attempts.length;await new Promise(done=>setTimeout(done,2200));assert.equal(attempts.length,beforeCount);
  if(phase.startsWith('consumed')){const rows=await hub.request<{sdkMessages:{type:string;deliveryStatus?:string}[]}>('message.sdkMessages',{sessionId});assert(rows.sdkMessages.some(row=>row.type==='user'&&row.deliveryStatus==='delivered'));evidence.consumedDelivery=true;}
  evidence.failed=failed.metadata.queryFailureEpisode;evidence.attempts=[...attempts];
  const row=app.db.getDatabase().prepare('SELECT metadata FROM sessions WHERE id=?').get(sessionId) as {metadata:string};assert.deepEqual(JSON.parse(row.metadata).queryFailureEpisode,failed.metadata.queryFailureEpisode);evidence.persisted=true;
  if(consumerMode){
   const episode=failed.metadata.queryFailureEpisode!;
   assert.equal(typeof episode.error,'string');assert(episode.error.includes(failure));
   const publicStatus=await hub.request<{ok:boolean;value:{status:string;lastReply?:string}}>('operation.invoke',{name:'work.status',input:{ref:{adapter:'hyperneo',id:sessionId}}});
   assert.equal(publicStatus.ok,true);assert.equal(publicStatus.value.status,'failed');assert.equal(publicStatus.value.lastReply,episode.error);
   const inputs=()=>app.db.getDatabase().prepare(`SELECT ${sdkMessageBodyAt('m.rowid')} AS body,send_status FROM sdk_messages m WHERE session_id=? AND message_type='user' ORDER BY seq`).all(consumerRoot) as {body:string;send_status:string}[];
   await until(()=>inputs().length>0,'real capped query never woke Neo');
   const recipient=inputs();assert.equal(recipient.length,1);assert(recipient[0].body.includes(episode.error));assert.equal(JSON.parse(recipient[0].body).neoWakeEvent,true);
   assert.deepEqual((terminal.details as {metadata:{queryFailureEpisode:unknown}}).metadata.queryFailureEpisode,episode);
   await until(()=>recipientStarts.length>0,'Neo wake did not reach its scripted SDK');assert.equal(recipientStarts.length,1);
   evidence.workStatus=publicStatus;evidence.recipientInputs=recipient;evidence.recipientSdkStarts=recipientStarts;evidence.originalErrorPersistedWithFailure=true;
  }
  const old=failed.metadata.queryFailureEpisode!.id;healthy=true;
  releaseLate();await new Promise(done=>setTimeout(done,150));assert.equal(attempts.length,beforeCount);delete process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS;
  const reset=await hub.request<{success:boolean}>('session.resetQuery',{sessionId,restartQuery:false});assert(reset.success);
  await hub.request('message.send',{sessionId,content:'Explicit recovery after fixing the cause'});
  if(phase==='consumed-init'){
   let choice:{uuid:string}|undefined;
   await until(async()=>{const rows=await hub.request<{sdkMessages:{type:string;uuid:string;action?:string;resolved?:boolean}[]}>('message.sdkMessages',{sessionId});choice=rows.sdkMessages.find(row=>row.type==='hyperneo_action'&&row.action==='sdk_resume_choice'&&!row.resolved);return !!choice;},'synthetic transcript recovery choice missing');
   await hub.request('session.sdkResumeChoice',{sessionId,choice:'start_fresh',messageUuid:choice!.uuid});
  }
  await until(async()=>{const state=(await read()).metadata.queryFailureEpisode;return !!state && state.id!==old && state.failures===0 && attempts.length>beforeCount;},'explicit recovery did not start a fresh successful episode');
  await until(async()=>{const rows=await hub.request<{sdkMessages:{type:string;is_error?:boolean;result?:string}[]}>('message.sdkMessages',{sessionId});return rows.sdkMessages.some(row=>row.type==='result'&&row.is_error===false&&row.result==='Recovered synthetic reply');},'explicit recovery never produced a successful parent result');
  evidence.recoveredParentResult=true;
  evidence.recovered=(await read()).metadata.queryFailureEpisode;evidence.originalError=failure;evidence.noHotLoop=true;
  if(consumerMode){
   const after=app.db.getDatabase().prepare("SELECT COUNT(*) AS count FROM sdk_messages WHERE session_id=? AND message_type='user'").get(consumerRoot) as {count:number};assert.equal(after.count,1);evidence.recipientCountAfterRecovery=after.count;
  }
 }
 evidence.passed=true;
}finally{
 stopErrors();releaseParent();finish();
 const sessions=app.sessionManager.getCachedSessions();
 let drainTimer:ReturnType<typeof setTimeout>|undefined;
 try{
  await Promise.race([
   Promise.all(sessions.map(async agent=>{
    const query=agent.queryPromise;agent.queryObject?.close();await query?.catch(()=>{});
    const replay=(agent as unknown as {queryModeHandler:{postSettlementFlush:Promise<boolean>|null}}).queryModeHandler.postSettlementFlush;
    if(replay){await replay;return true;}return false;
   })).then(drained=>{evidence.deferredFlushesDrained=drained.filter(Boolean).length;}),
   new Promise<never>((_,reject)=>{drainTimer=setTimeout(()=>reject(new Error('Owned replay cleanup did not settle')),5000);})
  ]);
 }finally{
  clearTimeout(drainTimer);await transport.close();await app.cleanup();globalThis.fetch=network;evidence.resourcesStopped=true;
  writeFileSync(join(run,'evidence/query-failure-governor.json'),JSON.stringify(evidence,null,2).replaceAll(run,'<synthetic-run>'));
 }
}
console.log(JSON.stringify(evidence).replaceAll(run,'<synthetic-run>'));
