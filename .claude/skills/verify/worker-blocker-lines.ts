process.env.HYPERNEO_SPACE ??= 'on';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';
const run = resolve(process.argv.at(-1)!);
const priorQuestion=process.argv.includes('--prior-question');
assert.equal(process.env.NODE_ENV, 'test'); assert.equal(process.env.HOME, join(run, 'home')); assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace','evidence','bin']) mkdirSync(join(run,name),{recursive:true});
writeFileSync(join(run,'bin/gh'),'#!/bin/sh\nexit 1\n',{mode:0o700});
const app=await createDaemonApp({config:{...getConfig({port:0,host:'127.0.0.1',dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableGoalProcessing:true},verbose:false});
assert.notEqual(app.server.port,8399);
await app.spaceRuntimeService.ready(); await app.jobProcessor.stop(); await waitForSdkBodyCopy(app.db.getDatabase());
const service=createNeoService(app.db,app.sessionManager,app.messageHub,app.internalEventBus);
const ws=new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`,{headers:{authorization:`Bearer ${await readLocalCredential()}`}} as unknown as string[]);
await new Promise<void>((done,fail)=>{ws.onopen=()=>done();ws.onerror=()=>fail(new Error('RPC unavailable'));});
const rpc=(name:string,input:unknown)=>new Promise<unknown>((done,fail)=>{const id=crypto.randomUUID();const timer=setTimeout(()=>fail(new Error(name+' timed out')),10000);ws.onmessage=e=>{const r=JSON.parse(String(e.data));if(r.id!==id&&r.requestId!==id)return;clearTimeout(timer);if(r.error)fail(new Error(JSON.stringify(r.error)));else done(r.data);};ws.send(JSON.stringify({id,type:'REQ',sessionId:'global',method:'operation.invoke',data:{name,input},timestamp:new Date().toISOString(),version:'1.0.0'}));});
const report:Record<string,unknown>={cases:[]};
const urls = ['https://github.com/example/work/pull/1', 'https://github.com/example/work/pull/2'];
const merged = new Set<string>();
Object.assign(service, {
  readPrs: async (requested: readonly string[]) => requested.map((url) => ({
    url, state: merged.has(url) ? 'MERGED' : 'OPEN', checks: 'none', review: 'none',
  })),
});
const root='neo:00000000-0000-4000-8000-000000009502';
const seed=(id:string)=>app.db.createSession({id,title:'Synthetic blocker report',workspacePath:join(run,'workspace'),createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),status:'active',config:{queryMode:'manual'},metadata:{messageCount:0,totalTokens:0,inputTokens:0,outputTokens:0,totalCost:0,toolCallCount:0}});
try {
 await seed(root);new NeoRepository(app.db.getDatabase()).reserveBinding({sessionId:root,kind:'neo',projectId:null});
 for(const [kind,message] of [['needs_human','Work paused.\nBlocked (needs_human): Awaiting synthetic approval'],['environment','Work paused.\nBlocked (environment): Synthetic network unavailable'],['ordinary','Blocked (needs_human): Quoted example\nOrdinary final line'], ['invalid-wait', 'Blocked (waiting): the other step'], ['pr-wait', `Work paused.\nBlocked (waiting): ${urls.join(', ')}`], ['timed-wait', 'Work paused.\nBlocked (waiting): 30 min: check the synthetic queue']] as const){
  const worker='synthetic-'+kind, id='todo-'+kind,at=Date.now();await seed(worker);
  const ask=service.todos.openMatter({id:kind,sessionId:root,projectId:null,originMessageId:null,title:kind,request:'Observe blocker',createdAt:at});
  const todo=service.todos.addTodo(id,ask.id,{title:kind,doneWhen:'Synthetic evidence exists',check:{pack:'core',kind:'evidence',params:{path:join(run,'missing-'+kind)}},instruction:'Synthetic assigned work',named:null},at);
  const ref={adapter:'hyperneo',id:worker};service.todoSessions.create(id,{verb:'send',ref});service.todoSessions.recordRef(id,ref,at);
  service.todoSessions.recordSent(id,{inputBefore:at,opening:'Synthetic assigned work',receipt:{executionId:worker,inputId:worker+'-input'}});
  service.todos.updateTodo(todo,{state:'doing',startedAt:at},at);
  const dispatch=await service.todoSessions.inputs.accept(id,root,{verb:'send',ref},'Synthetic assigned work',at);
  await service.todoSessions.inputs.recordOutcome(dispatch,{ref,receipt:{executionId:worker,inputId:worker+'-input'}},at);
  await app.db.saveUserMessage(worker,{type:'user',uuid:worker+'-input',session_id:worker,parent_tool_use_id:null,message:{role:'user',content:'Synthetic assigned work'}} as SDKMessage,'consumed');
  await new Promise(done=>setTimeout(done,5));
  if(priorQuestion&&kind==='needs_human') {
   const source={...ref,name:null,label:'Synthetic worker',provider:'hyperneo',link:null};
   const q=service.todos.askQuestion('prior-worker-question',ask.id,{text:'Prior synthetic approval',kind:'reply',options:null,multiple:false,noLabel:null,yesLabel:null,todoId:id,sourceSession:source},at);
   service.todos.questionAnswers.bind(q.id,id,source);
  }
  await app.db.saveSDKMessage(worker,{type:'result',subtype:'success',uuid:crypto.randomUUID(),parent_tool_use_id:null,is_error:false,result:message,duration_ms:1,duration_api_ms:1,num_turns:1,total_cost_usd:0,usage:{input_tokens:1,output_tokens:1},modelUsage:{},permission_denials:[]} as SDKMessage);
  const status=await rpc('work.status',{ref,since:at});
  await service.refreshDriverWork();
  const current=service.todos.getTodo(id),questions=service.todos.listQuestions(ask.id).filter(q=>q.todoId===id&&q.state==='open');
  (report.cases as unknown[]).push({kind,status,todo:current,questions});
  assert(!['needs-human', 'question'].includes(current?.blockedBy ?? ''));
  if (kind === 'environment') assert.equal(current?.blockedBy, 'environment');
  if (kind === 'invalid-wait') assert.equal(current?.blockedBy, null);
  if (kind === 'pr-wait') {
    const { entry } = (await rpc('neo.matter.read', { matterId: ask.id })) as { entry: { todos: NeoTodo[] } };
    const [waiting] = entry.todos;
    report.waiting = waiting;
    assert.equal(waiting.blockedBy, 'waiting');
    assert.deepEqual(current?.wait?.until, { pack: 'coding', kind: 'pr_merged', params: { urls } });
  }
  if (kind === 'timed-wait') {
    const { entry } = (await rpc('neo.matter.read', { matterId: ask.id })) as { entry: { todos: NeoTodo[] } };
    assert.equal(entry.todos[0].blockedBy, 'waiting');
    assert.equal(current?.blockedReason, 'check the synthetic queue');
    const left = (current?.wait?.reviewAt ?? 0) - Date.now();
    assert(left > 29 * 60_000 && left <= 30 * 60_000);
    await service.refreshDriverWork();
    assert.equal(service.todoSessions.inputs.list(id).length, 1);
    report.timedWait = entry.todos[0];
  }
  if (kind === 'needs_human') {
   assert.equal(current?.report, message);
   assert.equal(current?.state, priorQuestion ? 'blocked' : 'doing');
   assert.equal(current?.blockedBy, priorQuestion ? 'waiting' : null);
  }
  assert.equal(questions.length, priorQuestion && kind === 'needs_human' ? 1 : 0);
 }
 report.snapshot=await rpc('neo.snapshot',{});
 const jobs=app.db.getDatabase().prepare("SELECT payload FROM job_queue WHERE queue IN ('mailbox', 'neo_notes')").all();
 report.neoNotices=jobs;
 if (!priorQuestion) assert(JSON.stringify(jobs).includes('If you can answer this, reply to the worker'));
 report.publicTodo=await rpc('neo.todo.read',{todoId:'todo-needs_human'});
 assert(JSON.stringify(report.publicTodo).includes('Awaiting synthetic approval'));
 const originalNow=Date.now;
 const registry=app.sessionManager.getOperationRegistry();
 const refused=createOperationRegistry(registry.entries.map(entry=>['message.send','work.send'].includes(entry.name)?{...entry,execute:async()=>({kind:'rejected',reason:'Synthetic transport unavailable'})}:entry));
 Date.now=()=>originalNow()+60*60_000;
 let humanQuestion;
 try {
  await service.refreshDriverWork();
  await service.refreshDriverWork();
  const timed = service.todoSessions.inputs.list('todo-timed-wait').slice(1);
  assert.equal(timed.length, 1);
  assert.match(timed[0].message ?? '', /check the synthetic queue/);
  assert.equal(service.todos.getTodo('todo-timed-wait')?.wait, undefined);
  report.timeReleased = { continuations: timed.length, message: timed[0].message };
  const prWait = 'todo-pr-wait';
  const continuation = () => service.todoSessions.inputs.list(prWait).slice(1);
  merged.add(urls[0]);
  await service.refreshDriverWork();
  assert.equal(service.todos.getTodo(prWait)?.blockedBy, 'waiting');
  assert.equal(service.todos.listQuestions('pr-wait').length, 0);
  assert.equal(service.todoSessions.readNudge(prWait)?.nudges, 0);
  assert.equal(continuation().length, 0);
  merged.add(urls[1]);
  await service.refreshDriverWork();
  await service.refreshDriverWork();
  assert.equal(service.todos.getTodo(prWait)?.wait, undefined);
  assert.equal(continuation().length, 1);
  assert.match(continuation()[0].message ?? '', /merged/i);
  report.mergeReleased = { nudgesBeforeMerge: 0, continuations: continuation().length };
  report.afterDeadline={todo:service.todos.getTodo('todo-needs_human'),nudge:service.todoSessions.readNudge('todo-needs_human'),questions:service.todos.listQuestions('needs_human')};
  assert.equal(service.todos.listQuestions('needs_human').filter(q=>q.state==='open').length,priorQuestion?1:0);
  humanQuestion=service.todos.listQuestions('needs_human').find(q=>q.state==='open')??service.todos.askQuestion('neo-worker-question','needs_human',{text:'Approve the synthetic work?',kind:'reply',options:null,multiple:false,noLabel:null,yesLabel:null,todoId:'todo-needs_human',document:null},Date.now());
  assert.equal(service.todos.getTodo('todo-needs_human')?.blockedBy, 'waiting');
  if(!priorQuestion) service.todos.questionAnswers.bind(humanQuestion.id,'todo-needs_human',{...service.todoSessions.readRef('todo-needs_human')!,name:null,label:'Synthetic worker',provider:'hyperneo',link:null});
  app.sessionManager.setOperationRegistryProvider(()=>refused);
  report.answer=await rpc('neo.question.answer',{questionId:humanQuestion.id,answer:'Synthetic approval granted'});
  assert.equal(service.todos.getTodo('todo-needs_human')?.state, 'doing');
  await service.refreshDriverWork();
  await service.refreshDriverWork();
  report.pendingAnswer=await rpc('neo.question.get',{questionId:humanQuestion.id});
  report.pendingSnapshot=await rpc('neo.snapshot',{});
  assert.equal(service.todos.questionAnswers.pending().filter(route=>route.todoId==='todo-needs_human').length,1);
  assert.equal(service.todos.listQuestions('needs_human').filter(q=>q.state==='open').length,0);
  app.sessionManager.setOperationRegistryProvider(()=>registry);
  await service.deliverQuestionAnswers(humanQuestion.id);
  await service.refreshDriverWork();
 } finally {app.sessionManager.setOperationRegistryProvider(()=>registry);Date.now=originalNow;}
 const after=service.todos.getTodo('todo-needs_human');
 assert.equal(after?.wait, undefined);
 assert.equal(service.todos.listQuestions('needs_human').filter(q=>q.state==='open').length,0);
 report.afterAnswer={todo:after,routes:service.todos.questionAnswers.list(humanQuestion.id)};
 report.passed=true;
 console.log(`PASS: ${(report.cases as unknown[]).length} worker reports, 0 PR-wait nudges, 1 continuation`);
} catch(error){report.error=String(error);throw error;}
finally{ws.close();await service.dispose();await app.cleanup();report.resourcesClosed=true;writeFileSync(join(run,'evidence/blocker-lines.json'),JSON.stringify(report,null,2));}
