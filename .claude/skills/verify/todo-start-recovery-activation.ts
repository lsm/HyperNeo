process.env.HYPERNEO_SPACE ??= 'on';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { withWorkerProvenance } from '../../../packages/daemon/src/lib/drivers/worker-provenance.ts';
import { createFindWorkOperation } from '../../../packages/daemon/src/lib/drivers/find-operation.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { neoWorkerReply } from '../../../packages/daemon/src/lib/neo/driver-work.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createNeoTodoRunner } from '../../../packages/daemon/src/lib/neo/todo-runner.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoTodo } from '../../../packages/shared/src/types/neo-ask.ts';

const [mode,directory]=process.argv.slice(2),run=resolve(directory);
assert.equal(mode,'verify'); assert.equal(process.env.NODE_ENV,'test');
assert.equal(process.env.HOME,join(run,'home')); assert.equal(process.env.HYPERNEO_DATA_DIR,join(run,'data'));
for(const path of ['workspace','bin','evidence']) mkdirSync(join(run,path),{recursive:true});
writeFileSync(join(run,'bin/gh'),'#!/bin/sh\nexit 1\n',{mode:0o700});
const network=globalThis.fetch;
globalThis.fetch=(()=>{throw new Error('External HTTP disabled');}) as typeof fetch;
const dbPath=join(run,'data/daemon.db');
let service: NeoService | undefined;
const register=NeoService.prototype.registerTurnContext;
NeoService.prototype.registerTurnContext=function () {
  service=this;
  return register.call(this);
};
const app=await createDaemonApp({config:getConfig({port:0,host:'127.0.0.1',dbPath}),verbose:false})
  .finally(()=>{ NeoService.prototype.registerTurnContext=register; });
assert.notEqual(app.server.port,8399);
const hub=new MessageHub({defaultSessionId:'global'}), transport=new WebSocketClientTransport({ createSocket: createLocalSocket,url:`ws://127.0.0.1:${app.server.port}/ws`});
hub.registerTransport(transport);
const db=app.db.getDatabase(),store=new NeoAskTodoRepository(db),sessions=new NeoTodoSessionRepository(db);
const prepare=db.prepare.bind(db),replay=app.db.gateway.onChanges,read=sessions.read.bind(sessions);
let admission=false,mainSql=0,held=false,watchTables=false,recoveryWrites=0;
const tables:string[]=[],effects:string[]=[],notes:string[]=[],warnings:string[]=[],calls:string[]=[];
db.prepare=((sql:string)=>{if(admission && /neo_todos|neo_matters|neo_questions|neo_todo_sessions/.test(sql)) mainSql++; return prepare(sql);}) as typeof db.prepare;
app.db.gateway.onChanges=changes=>{if(watchTables) tables.push(...changes.map(change=>change.table)); replay(changes);};
const visible=()=>hub.request<{ok:true;entry:{todos:NeoTodo[]}}>('operation.invoke',{name:'neo.matter.read',input:{matterId:'ask'}});
const ref = { adapter: 'hyperneo', id: 'recovered-worker' };
const place = { machine: 'synthetic', name: 'Fixture', folder: join(run, 'workspace') };
const work = { ref, place, title: 'Recovered worker', status: 'running', lastActivityAt: 4 };
const peerRef={adapter:'codex-desktop',id:'peer-worker',daemon:'peer'};
const peerPlace={machine:'peer',name:'Fixture',daemon:'peer'};
const peerWork={...work,ref:peerRef,place:peerPlace};
const peerMarker='Todo dispatch: peer-start/100';
const tailRef={...ref,id:'tail-worker',daemon:'peer'};
const tail=Array.from({length:8},(_,i)=>({at:6+i,text:'Later input'}));
let mirrorFault=false;
const peerSearch=createOperationRegistry([createFindWorkOperation({
  adapters:()=>[],
  mirrorProjects:async()=>{ if (mirrorFault) throw new Error('Synthetic mirror fault'); },
  remote:{
    list:()=>[{daemonId:'peer'}],
    invoke:async(daemon,name,input)=>{
      assert.equal(daemon,'peer'); assert.equal(name,'work.find');
      assert.equal(input.since,0); assert.equal(input.localOnly,true);
      if (!input.cursor) return {places:[],unreachable:[],more:true,cursor:'50.0'};
      assert.equal(input.cursor,'50.0');
      return {places:[{
        place:peerPlace,work:[peerWork],lastActivityAt:4,openCount:1,archivedCount:0,adapters:[peerRef.adapter]
      }],unreachable:[]};
    }
  }
})]);
const runner=createNeoTodoRunner({ limits: () => ({ running: 99, perGroup: 99 }),store,sessions,write:async(op,args)=>{
  if ((args as {method?:string}).method === 'recover') recoveryWrites++;
  try { return await app.db.gateway.run(op,args); }
  finally { if((args as {method?:string}).method==='recover') admission=false; }
},packs:()=>[],changed:()=>{effects.push('changed');},
  tell: async () => {},
  attend:async(event)=>{ effects.push('tell'); notes.push(String(event.facts.text)); },
  invoke:async(_caller,name,input)=>{
    calls.push(name);
    if (name === 'work.find' && input.daemon === 'peer')
      return invokeOperation(peerSearch,name,input,_caller);
    if (name === 'work.adapters' && input.daemon === 'peer')
      return {kind:'completed',value:{ok:true,value:[{id:peerRef.adapter,capabilities:['status']}]}};
    if (name === 'work.status' && (input.ref as {id?:string})?.id === tailRef.id)
      return {kind:'completed',value:{ok:true,value:{...work,ref:tailRef,status:'done',recentInputs:tail}}};
    if (name === 'work.status' && (input.ref as {daemon?:string})?.daemon === 'peer')
      return {kind:'completed',value:{ok:true,value:peerWork}};
    if (name === 'work.read') {
      assert.equal(input.daemon,'peer');
      if (input.sessionId===tailRef.id) {
        const {daemon: _daemon,...local}=input;
        return invokeOperation(app.sessionManager.getOperationRegistry(),name,local,_caller);
      }
      return {kind:'completed',value:{ok:true,value:{
        sessionId:peerRef.id,matchedInput:{adapter:peerRef.adapter,marker:peerMarker},
        turns:[{messageId:'accepted',role:'user',at:3,text:peerMarker}],
      }}};
    }
    if (name === 'work.find') return {kind:'completed',value:{places:[{
      place, work:[work], lastActivityAt:4, openCount:1, archivedCount:0, adapters:[ref.adapter]
    }],unreachable:[]}};
    assert.equal(name,'work.status','Recovery must never dispatch a second worker');
    return {kind:'completed',value:{ok:true,value:{...work,recentInputs:[{
      at:3,text:'Todo dispatch: recover/2\nContinue work',
    }]}}};
  }
});
const refresh=()=>runner.refresh((_message,error)=>{warnings.push(String(error));});
const result:Record<string,unknown>={runtimeRecoveryActivated:true};
const seed=(id:string, claim=true, instruction='Continue work')=>{
  store.addTodo(id,'ask',{ approvedAt: 1,title:id,doneWhen:'Observed',check:null,instruction,named:null},1);
  sessions.create(id,{verb:'start',adapter:'hyperneo',place:{machine:'synthetic',name:'Fixture',folder:join(run,'workspace')}});
  if (claim) store.claimStart(store.getTodo(id)!,2);
};
try {
  await app.spaceRuntimeService.ready(); await app.jobProcessor.stop(); await transport.connect();
  const root='neo:10000000-0000-4000-8000-000000009069';
  await app.db.createSession({id:root,title:'Synthetic recovery activation',workspacePath:join(run,'workspace'),createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),status:'active',config:{queryMode:'manual'},metadata:{messageCount:0,totalTokens:0,inputTokens:0,outputTokens:0,totalCost:0,toolCallCount:0}});
  new NeoRepository(db).reserveBinding({sessionId:root,kind:'neo',projectId:null});
  store.openMatter({id:'ask',projectId:null,sessionId:root,originMessageId:null,title:'Recover full work',request:'Keep full work',createdAt:1});
  seed('recover');
  const report='Complete recovery report 🦊\n'.repeat(20000).trim();
  prepare('UPDATE neo_todos SET report=? WHERE id=?').run(report,'recover');
  store.addTodo('gone','ask',{ approvedAt: 1,title:'Gone',doneWhen:'Observed',check:null,instruction:null,named:null},3);
  prepare("UPDATE neo_todos SET state='removed' WHERE id='gone'").run();
  store.askQuestion('stale-start','ask',{kind:'reply',text:'Ready?',todoId:'gone',options:null,multiple:false,yesLabel:null,noLabel:null},3);
  const before=await visible();
  db.exec("CREATE TRIGGER refuse_stamp BEFORE UPDATE ON neo_matters BEGIN SELECT RAISE(ABORT, 'synthetic recovery rollback'); END");
  admission=true; watchTables=true; await refresh(); admission=false; watchTables=false;
  assert(warnings.some(line=>line.includes('synthetic recovery rollback')));
  assert.equal(sessions.readStartInterrupted('recover'),false,'Refused recovery must not forbid retry');
  assert.deepEqual(await visible(),before); assert.deepEqual(effects,[]); assert.deepEqual(tables,[]);
  db.exec('DROP TRIGGER refuse_stamp'); warnings.length=0; result.rollbackPreservesFlagAndCard=true;
  db.exec('BEGIN IMMEDIATE'); held=true; admission=true; watchTables=true;
  let replied=false,error:unknown;
  const pending=refresh(); void pending.then(()=>{replied=true;},caught=>{error=caught;replied=true;});
  await new Promise(resolve=>setTimeout(resolve,80)); if(error) throw error;
  assert.equal(replied,false); assert.equal(tables.length,0); assert.deepEqual(effects,[]);
  assert.deepEqual(await visible(),before); await hub.request('system.health',{});
  db.exec('ROLLBACK'); held=false;
  await pending; admission=false; watchTables=false;
  assert.deepEqual(warnings,[]); assert.equal(effects[0],'changed');
  const recovered = (await visible()).entry.todos.find(todo=>todo.id==='recover');
  console.log(JSON.stringify({state: recovered?.state, blockedReason: recovered?.blockedReason}));
  assert.equal(recovered?.state, 'doing', 'The worker card must resume after a restart');
  assert.equal(recovered.report, report);
  assert.equal(sessions.readStartInterrupted('recover'),false); assert(tables.includes('neo_todo_sessions'));
  assert.deepEqual(sessions.readRef('recover'), ref);
  assert.deepEqual(notes,[]); result.commitBeforeReply=true; result.workerRecovered=true;
  result.fullReport={bytes:Buffer.byteLength(report),sha256:createHash('sha256').update(report).digest('hex')};
  const prior=recoveryWrites; await refresh(); await refresh(); assert.equal(recoveryWrites,prior); result.repeatedRecoveryQuiet=true;
  seed('late'); const stale=await read('unrecordedStarts'); assert(stale.includes('late'));
  sessions.recordRef('late',{adapter:'hyperneo',id:'bound-worker'},4);
  sessions.read=((method:string,...args:unknown[])=>method==='unrecordedStarts'?Promise.resolve(stale):Reflect.apply(read,sessions,[method,...args])) as typeof sessions.read;
  await refresh(); sessions.read=read;
  assert.equal(sessions.readStartInterrupted('late'),false); assert.equal(store.getTodo('late')!.state,'doing');
  assert.equal(notes.length,0); assert.deepEqual(warnings,[]); result.lateBindingPreserved=true;
  assert.equal(mainSql,0); result.recoveryAdmissionMainSql=mainSql; result.recoveryWrites=recoveryWrites; result.noDispatch=calls.every(name=>name==='work.status' || name==='work.find');
  assert(result.noDispatch);
  store.addTodo('peer-start','ask',{approvedAt:1,title:'Peer work',doneWhen:'Observed',check:null,instruction:'Continue work',named:null},1);
  sessions.create('peer-start',{verb:'start',adapter:peerRef.adapter,place:peerPlace});
  store.claimStart(store.getTodo('peer-start')!,100);
  await refresh();
  assert.deepEqual(warnings,[]);
  assert.deepEqual(sessions.readRef('peer-start'),peerRef);
  assert.equal((await visible()).entry.todos.find(todo=>todo.id==='peer-start')?.state,'doing');
  assert.equal(calls.filter(name=>name==='work.read').length,1);
  assert(!calls.some(name=>name==='work.start' || name==='work.send'));
  result.peerMarkerRecovered=true;
  seed('missing-from-tail',false);
  sessions.queueOn('missing-from-tail',tailRef,'');
  const overdue=Date.now()-6*60_000;
  store.claimStart(store.getTodo('missing-from-tail')!,overdue);
  const marker=`Todo dispatch: missing-from-tail/${overdue}`;
  await app.db.createSession({id:tailRef.id,title:'Peer worker',workspacePath:join(run,'workspace'),createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),status:'active',config:{queryMode:'manual'},metadata:{messageCount:0,totalTokens:0,inputTokens:0,outputTokens:0,totalCost:0,toolCallCount:0}});
  const saveTailInput=(status:'failed'|'consumed')=>app.db.getSDKMessageRepo().saveUserMessage(tailRef.id,{
    type:'user',uuid:crypto.randomUUID(),session_id:tailRef.id,parent_tool_use_id:null,
    message:{role:'user',content:withWorkerProvenance(`${marker}\nContinue work`,{
      model:'fixture',effort:'medium',harness:'hyperneo',
    })},
  },status);
  saveTailInput('failed');
  assert.equal(app.db.getSDKMessageRepo().flushMessageSearchIndex().failed,0);
  await refresh();
  assert.equal((await visible()).entry.todos.find(todo=>todo.id==='missing-from-tail')?.state,'doing');
  assert.equal(sessions.readRef('missing-from-tail'),null);
  assert(!calls.some(name=>name==='work.start' || name==='work.send'));
  assert(notes.some(note=>note.includes('waiting for worker confirmation')));
  result.overdueRecoverySurfaced=true;
  saveTailInput('consumed');
  assert.equal(app.db.getSDKMessageRepo().flushMessageSearchIndex().failed,0);
  await refresh();
  assert.deepEqual(warnings,[]);
  assert.deepEqual(sessions.readRef('missing-from-tail'),tailRef);
  result.cappedInputWindowStayedPending=true;
  result.hyperneoMarkerRecoveredFromHistory=true;

  mirrorFault=true;
  assert.deepEqual(await invokeOperation(peerSearch,'work.find',{daemon:'peer',since:0},{
    source:'internal',role:'neo',
  }),{kind:'failed',code:'execution_failed',message:'Synthetic mirror fault'});
  result.mirrorFaultReported=true;
  assert(service);
  seed('drain',false,'Keep working. '.repeat(2000)); seed('later',false);
  const registry=app.sessionManager.getOperationRegistry();
  const get=registry.get;
  const entered=Promise.withResolvers<void>();
  const release=Promise.withResolvers<void>();
  let starts=0;
  registry.get=(name)=>{
    const operation=get(name);
    return name==='work.start' && operation ? {...operation,execute:async(input)=>{
      const {message}=input as {message:string};
      assert.match(message,/^Todo dispatch:/); assert(message.length<=20_000);
      assert(message.includes(neoWorkerReply('drain')));
      result.cappedDispatchKeptFooter=true;
      starts++; entered.resolve(); await release.promise;
      return {ok:true,value:{...work,ref:{adapter:'hyperneo',id:'drained-worker'}}};
    }} : operation;
  };
  const pendingStart=service.todoRunner.start('drain');
  let shutdown: Promise<void> | undefined;
  try {
    await Promise.race([entered.promise, pendingStart.then(()=>{ throw new Error('Driver start was not reached'); })]);
    await transport.close();
    shutdown=app.cleanup();
    const later=await service.todoRunner.start('later');
    assert(!later.ok && later.reason.startsWith('daemon_stopping:'));
    assert.equal(sessions.readRef('drain'),null);
  } finally {
    release.resolve();
    await pendingStart;
    await shutdown;
    registry.get=get;
  }
  const saved=new Database(dbPath,{readonly:true});
  try {
    assert.deepEqual(new NeoTodoSessionRepository(saved).readRef('drain'),{adapter:'hyperneo',id:'drained-worker'});
    assert.equal(new NeoAskTodoRepository(saved).getTodo('later')?.state,'todo');
    assert.equal(starts,1);
    result.shutdownDrained=true;
  } finally { saved.close(); }
  result.verified=true;
} finally {
  if(held) db.exec('ROLLBACK'); db.prepare=prepare; app.db.gateway.onChanges=replay; sessions.read=read;
  await transport.close(); await app.cleanup(); globalThis.fetch=network; result.resourcesStopped=true;
  writeFileSync(join(run,'evidence/todo-start-recovery-activation.json'),JSON.stringify(result,null,2).replaceAll(run,'<synthetic-run>'));
}
console.log(JSON.stringify(result).replaceAll(run,'<synthetic-run>'));
