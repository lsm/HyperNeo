import '../../../packages/daemon/tests/unit/helpers/register-space-schema.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Session } from '../../../packages/shared/src/mod.ts';
import type { SessionToolSelection } from '../../../packages/shared/src/types/session-tool-choice.ts';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { Server } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { ListToolsRequestSchema } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js';

import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { AgentSession } from '../../../packages/daemon/src/lib/agent/agent-session.ts';

const run=resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV,'test');
assert.equal(process.env.HOME,join(run,'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR,join(run,'data'));
assert(!existsSync(join(run,'data')));
for(const name of ['home','workspace','evidence']) mkdirSync(join(run,name),{recursive:true});
const {createDaemonApp}=await import('../../../packages/daemon/src/app.ts');
const {getConfig}=await import('../../../packages/daemon/src/config.ts');
const {MessageHub,WebSocketClientTransport}=await import('../../../packages/shared/src/mod.ts');
const mcp=new Server({name:'synthetic-browser',version:'1'},{capabilities:{tools:{}}});
mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'navigate',inputSchema:{type:'object'}}]}));
const client=new Client({name:'synthetic-projection',version:'1'});
const [a,b]=InMemoryTransport.createLinkedPair();
await mcp.connect(a);
await client.connect(b);
let app:Awaited<ReturnType<typeof createDaemonApp>>|undefined;
let transport:InstanceType<typeof WebSocketClientTransport>|undefined;
let duplicate:AgentSession|undefined;
let restoreLookup=()=>{};
const evidence:Record<string,unknown>={pass:false,queryStarted:false};
try {
  app=await createDaemonApp({config:{...getConfig({host:'127.0.0.1',port:0,dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});
  assert.notEqual(app.server.port,8399);
  const hub=new MessageHub({defaultSessionId:'global'});
  transport=new WebSocketClientTransport({url:`ws://127.0.0.1:${app.server.port}/ws`,autoReconnect:false,createSocket:url=>createLocalSocket(url,join(run,'data/local-rpc.credential'))});
  hub.registerTransport(transport);
  await transport.initialize();
  const registry=await hub.request<{servers:{id:string}[]}>('mcp.registry.list',{});
  for(const server of registry.servers) await hub.request('mcp.registry.setEnabled',{id:server.id,enabled:false});
  const {server}=await hub.request<{server:{id:string}}>('mcp.registry.create',{name:'fixture-registry',sourceType:'stdio',command:'not-executed',enabled:false,env:{FIXTURE_ONLY:'synthetic'}});
  const {skill:wrapper}=await hub.request<{skill:{id:string}}>('skill.create',{params:{name:'fixture-wrapper',displayName:'Fixture wrapper',description:'Fixture only',sourceType:'mcp_server',config:{type:'mcp_server',appMcpServerId:server.id},enabled:false,validationStatus:'valid'}});
  const {skill:instruction}=await hub.request<{skill:{id:string}}>('skill.create',{params:{name:'fixture-instruction',displayName:'Fixture instruction',description:'Fixture only',sourceType:'builtin',config:{type:'builtin',commandName:'fixture-instruction'},enabled:false,validationStatus:'valid'}});
  const {sessionId}=await hub.request<{sessionId:string}>('session.create',{workspacePath:join(run,'workspace'),config:{model:'haiku',provider:'anthropic',thinkingLevel:'off',queryMode:'manual',sdkToolsPreset:['Read']}});
  await app.jobProcessor.stop();
  const raw=app.db.getDatabase();
  const {skill:doomed}=await hub.request<{skill:{id:string}}>('skill.create',{params:{name:'deleted-skill',displayName:'Deleted fixture',description:'Synthetic',sourceType:'builtin',config:{type:'builtin',commandName:'deleted-fixture'},enabled:false,validationStatus:'valid'}});
  const {server:removedServer}=await hub.request<{server:{id:string}}>('mcp.registry.create',{name:'deleted-server',sourceType:'stdio',command:'not-executed',enabled:false});
  const {skill:orphan}=await hub.request<{skill:{id:string}}>('skill.create',{params:{name:'orphan-wrapper',displayName:'Orphan wrapper',description:'Synthetic',sourceType:'mcp_server',config:{type:'mcp_server',appMcpServerId:removedServer.id},enabled:false,validationStatus:'valid'}});
  const disabledSkills=[wrapper.id,instruction.id,doomed.id,orphan.id];
  const seeded:SessionToolSelection={version:1,choices:{
    [`mcp:${server.id}`]:{selected:false,aliases:['frozen-fixture']},
    [`skill:${instruction.id}`]:{selected:false},
    [`skill:${doomed.id}`]:{selected:false},
    [`mcp:${removedServer.id}`]:{selected:false,aliases:['deleted-fixture']},
  }};
  assert.equal(await app.db.casSessionRuntimeSettings(app.db.captureSessionRuntimeSettings(sessionId)!,{toolSelection:seeded,tools:{disabledSkills}}),'won');
  await app.sessionManager.interruptInMemorySession(sessionId);
  const reload=async()=>(await hub.request<{session:Session}>('session.get',{sessionId})).session;
  await reload();
  duplicate=await AgentSession.fromInit({sessionId,workspacePath:join(run,'workspace'),model:'haiku',provider:'anthropic'},app.db,hub,app.internalEventBus,async()=>null,'haiku');
  const runtimeMcp={fixtureRuntime:{command:'not-executed'}};
  duplicate.mergeRuntimeMcpServers(runtimeMcp);
  const originalLookup=app.taskAgentManager.getCachedAgentSessionById.bind(app.taskAgentManager);
  app.taskAgentManager.getCachedAgentSessionById=id=>id===sessionId?duplicate!:originalLookup(id);
  restoreLookup=()=>{app!.taskAgentManager.getCachedAgentSessionById=originalLookup;};
  const choose=(id:string,key:string,selected:boolean)=>
    hub.request<{ok:boolean;reason?:string}>('operation.invoke',{name:'session.tools.setChoice',input:{sessionId:id,key,selected}});
  const chooseHere=(key:string,selected:boolean)=>choose(sessionId,key,selected);
  const settings={useClaudeCodePreset:false};
  const tools={...settings,disabledSkills};
  const originalCapture=app.db.captureSessionRuntimeSettings.bind(app.db);
  app.db.captureSessionRuntimeSettings=()=>{throw new Error('caller-thread preference capture');};
  try {
    assert.deepEqual(await hub.request('session.update',{sessionId,config:{tools:settings}}),{success:true});
    evidence.workerCaptureVerified=true;
  } finally {app.db.captureSessionRuntimeSettings=originalCapture;}
  assert.deepEqual((await reload()).config.tools,tools);
  assert.deepEqual((await reload()).config.toolSelection,seeded);
  evidence.omittedSkillsPreserved=true;
  assert.deepEqual(await hub.request('session.update',{sessionId,config:{autoScroll:false,toolSelection:seeded,tools:{...settings,disabledSkills:[]}}}),{success:true});
  let session=await reload();
  assert.equal(session.config.autoScroll,false);
  assert.deepEqual(session.config.toolSelection,seeded);
  assert.deepEqual(session.config.tools,tools);
  evidence.explicitLegacyListIgnored=true;

  assert((await chooseHere(`mcp:${server.id}`,true)).ok);
  assert((await chooseHere(`skill:${instruction.id}`,true)).ok);
  assert((await chooseHere(`skill:${instruction.id}`,false)).ok);
  session=await reload();
  assert.deepEqual(session.config.toolSelection!.choices[`mcp:${server.id}`],{selected:true,aliases:['frozen-fixture']});
  assert.equal(session.config.toolSelection!.choices[`skill:${instruction.id}`]?.selected,false);
  assert.deepEqual(session.config.tools,tools);
  assert.deepEqual(session.config.sdkToolsPreset,['Read']);
  assert.deepEqual(duplicate.getSessionData().config.toolSelection,session.config.toolSelection);
  assert.deepEqual(duplicate.getSessionData().config.tools,tools);
  assert.deepEqual(duplicate.getSessionData().config.mcpServers,runtimeMcp);
  evidence.canonicalChoicesVerified=true;

  const beforeFailure=app.db.captureSessionRuntimeSettings(sessionId)!;
  raw.exec("CREATE TRIGGER settings_failure BEFORE UPDATE ON sessions WHEN NEW.config IS NOT OLD.config BEGIN SELECT RAISE(ABORT,'synthetic settings failure'); END");
  await assert.rejects(hub.request('session.update',{sessionId,config:{tools:{useClaudeCodePreset:true}}}));
  raw.exec('DROP TRIGGER settings_failure');
  assert.equal(app.db.captureSessionRuntimeSettings(sessionId)!.config,beforeFailure.config);
  assert.deepEqual((await reload()).config.toolSelection,session.config.toolSelection);
  assert.deepEqual(duplicate.getSessionData().config.toolSelection,session.config.toolSelection);
  assert.deepEqual(duplicate.getSessionData().config.tools,tools);
  evidence.failedWriteKeptCachesAndStorage=true;

  assert.deepEqual(await hub.request('skill.delete',{id:doomed.id}),{success:true});
  assert.deepEqual(await hub.request('mcp.registry.delete',{id:removedServer.id}),{success:true});
  const beforeDeletedSave=(await reload()).config;
  assert.deepEqual(await hub.request('session.update',{sessionId,config:{autoScroll:true,tools:{...settings,disabledSkills:[instruction.id]}}}),{success:true});
  session=await reload();
  assert.equal(session.config.autoScroll,true);
  assert.deepEqual(session.config.tools,tools);
  assert.deepEqual(session.config.toolSelection,beforeDeletedSave.toolSelection);
  for (const key of [`skill:${doomed.id}`,`mcp:${removedServer.id}`]) {
    assert.deepEqual(await chooseHere(key,true),{ok:false,reason:'missing-definition'});
    assert.equal((await reload()).config.toolSelection!.choices[key]?.selected,false);
  }
  assert.deepEqual(duplicate.getSessionData().config.tools,tools);
  assert.deepEqual(duplicate.getSessionData().config.toolSelection,session.config.toolSelection);
  assert(!app.sessionManager.getCachedSession(sessionId)?.queryObject);
  assert(!duplicate.queryObject);
  assert.equal((await hub.request<{state:string}>('session.getToolInventory',{sessionId})).state,'not_running');
  assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name),['navigate']);
  evidence.deletedDefinitionSaves=true;
  const {server:siblingServer}=await hub.request<{server:{id:string}}>('mcp.registry.create',{name:'sibling-server',sourceType:'stdio',command:'not-executed',enabled:false});
  const {sessionId:independentSession}=await hub.request<{sessionId:string}>('session.create',{workspacePath:join(run,'workspace'),config:{model:'haiku',provider:'anthropic',thinkingLevel:'off',queryMode:'manual'}});
  for(const selected of [true,false]) {
    const pick=(id:string,serverId:string)=>choose(id,`mcp:${serverId}`,selected).then(result=>{assert(result.ok);return result;});
    const commit=app.db.casSessionToolPreferences.bind(app.db);
    let release!:()=>void;
    let captured!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve;});
    const ready=new Promise<void>(resolve=>{captured=resolve;});
    let first=true;
    app.db.casSessionToolPreferences=async(...args)=>{
      if(args[0].id===sessionId&&first){first=false;captured();await held;}
      return commit(...args);
    };
    const requests:Promise<unknown>[]=[];
    try {
      requests.push(pick(sessionId,server.id));
      await Promise.race([ready,requests[0].then(()=>{throw new Error('expected held commit');})]);
      requests.push(pick(sessionId,siblingServer.id));
      await pick(independentSession,server.id);
      release();
      const results=await Promise.allSettled(requests);
      evidence[`choice${selected}ConcurrentResults`]=results;
      assert.deepEqual(results.map(result=>result.status),['fulfilled','fulfilled']);
      session=await reload();
      for(const id of [server.id,siblingServer.id]){
        assert.equal(session.config.toolSelection!.choices[`mcp:${id}`]?.selected,selected);
      }
      assert.deepEqual(duplicate.getSessionData().config.toolSelection,session.config.toolSelection);
      assert.deepEqual(duplicate.getSessionData().config.mcpServers,runtimeMcp);
    } finally {
      release();
      await Promise.allSettled(requests);
      app.db.casSessionToolPreferences=commit;
    }
  }
  evidence.concurrentSessionOverrides=true;
  evidence.independentSessionNotBlocked=true;
  evidence.selection=session.config.toolSelection;
  evidence.tools=session.config.tools;
  evidence.sessionId=sessionId;
  evidence.serverId=server.id;
  evidence.bothCacheOwnersSynchronized=true;
  evidence.runtimeMcpPreserved=true;
} finally {
  restoreLookup();
  await duplicate?.cleanup();
  await transport?.close();
  await app?.cleanup();
  await client.close();
  await mcp.close();
  writeFileSync(join(run,'evidence/legacy-session-tools.json'),JSON.stringify(evidence,null,2));
}
const restarted=await createDaemonApp({config:{...getConfig({host:'127.0.0.1',port:0,dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});
const hub2=new MessageHub({defaultSessionId:'global'});
const connection=new WebSocketClientTransport({url:`ws://127.0.0.1:${restarted.server.port}/ws`,autoReconnect:false,createSocket:url=>createLocalSocket(url,join(run,'data/local-rpc.credential'))});
hub2.registerTransport(connection);
try {
  assert.notEqual(restarted.server.port,8399);
  await connection.initialize();
  const session=(await hub2.request<{session:Session}>('session.get',{sessionId:evidence.sessionId})).session;
  assert.deepEqual(session.config.toolSelection,evidence.selection);
  assert.deepEqual(session.config.tools,evidence.tools);
  evidence.restartRetainedPreferences=true;
  evidence.pass=true;
  console.log('PASS: settings preserve legacy IDs and aliases; canonical choices, deleted definitions, cache synchronization, rollback and restart');
} finally {
  await connection.close();
  await restarted.cleanup();
  writeFileSync(join(run,'evidence/legacy-session-tools.json'),JSON.stringify(evidence,null,2));
}
