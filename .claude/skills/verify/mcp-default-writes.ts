import '../../../packages/daemon/tests/unit/helpers/register-space-schema.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Session } from '../../../packages/shared/src/mod.ts';
import type { SessionToolSelection } from '../../../packages/shared/src/types/session-tool-choice.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { captureToolPreferenceRow } from '../../../packages/daemon/src/storage/repositories/tool-preference-commit.ts';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { Server } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { ListToolsRequestSchema } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js';

const run=resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV,'test');
assert.equal(process.env.HOME,join(run,'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR,join(run,'data'));
assert(!existsSync(join(run,'data')));
for(const name of ['home','workspace','evidence']) mkdirSync(join(run,name),{recursive:true});
const {createDaemonApp}=await import('../../../packages/daemon/src/app.ts');
const {getConfig}=await import('../../../packages/daemon/src/config.ts');
const {MessageHub,WebSocketClientTransport}=await import('../../../packages/shared/src/mod.ts');
const connect = (port: number) => new WebSocketClientTransport({
  url: `ws://127.0.0.1:${port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
const mcp=new Server({name:'synthetic-browser',version:'1'},{capabilities:{tools:{}}});
mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'navigate',inputSchema:{type:'object'}}]}));
const client=new Client({name:'synthetic-projection',version:'1'});
const [a,b]=InMemoryTransport.createLinkedPair();
await mcp.connect(a);
await client.connect(b);
let app:Awaited<ReturnType<typeof createDaemonApp>>|undefined;
let transport:InstanceType<typeof WebSocketClientTransport>|undefined;
const evidence:Record<string,unknown>={mcpDefaultCallerWired:true,skillDefaultCallerWired:true,importDefaultCallerWired:true,sdkConsumerWired:false,sdkApplyVerified:false,queryStarted:false};
let stopEvents=()=>{};
try {
  app=await createDaemonApp({config:{...getConfig({host:'127.0.0.1',port:0,dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});
  assert.notEqual(app.server.port,8399);
  const hub=new MessageHub({defaultSessionId:'global'});
  transport=connect(app.server.port);hub.registerTransport(transport);await transport.initialize();
  for(const row of (await hub.request<{servers:{id:string}[]}>('mcp.registry.list',{})).servers)await hub.request('mcp.registry.setEnabled',{id:row.id,enabled:false});
  const {server}=await hub.request<{server:{id:string}}>('mcp.registry.create',{name:'rpc-default-fixture',sourceType:'stdio',command:'not-executed',enabled:false});
  await hub.request('skill.create',{params:{name:'rpc-default-wrapper',displayName:'Fixture wrapper',description:'Synthetic',sourceType:'mcp_server',config:{type:'mcp_server',appMcpServerId:server.id},enabled:false,validationStatus:'valid'}});
  const {sessionId}=await hub.request<{sessionId:string}>('session.create',{workspacePath:join(run,'workspace'),config:{model:'haiku',provider:'anthropic',thinkingLevel:'off',queryMode:'manual',sdkToolsPreset:['Read']}});
  const raw=app.db.getDatabase();
  const original:SessionToolSelection={version:1,choices:{[`mcp:${server.id}`]:{selected:false,aliases:['frozen-rpc-default']}}};
  raw.prepare("UPDATE global_settings SET settings=json_set(settings,'$.toolSelectionDefaults',json(?)) WHERE id=1").run(JSON.stringify(original));
  assert.equal(await app.db.casSessionRuntimeSettings(app.db.captureSessionRuntimeSettings(sessionId)!,{toolSelection:original}),'won');
  const {SpaceRepository}=await import('../../../packages/daemon/src/storage/repositories/space-repository.ts');const spaces=new SpaceRepository(raw);
  const fixtures=['inheriting','veto'].map(name=>spaces.createSpace({slug:name,name,workspacePath:join(run,name)}));
  for(const space of fixtures)raw.prepare('UPDATE spaces SET config=?,stopped=1 WHERE id=?').run(JSON.stringify({toolSelectionDefaults:original}),space.id);
  app.db.mcpEnablement.setOverride('space',fixtures[1].id,server.id,false);
  const readDefault=(id?:string)=>{const target=captureToolPreferenceRow(raw,id?{table:'spaces',id}:{table:'global_settings',id:1});return JSON.parse(String(target.row![id?'config':'settings'])).toolSelectionDefaults as SessionToolSelection;};
  const selected=(id:string|undefined,key=server.id)=>readDefault(id).choices[`mcp:${key}`]!.selected;
  const legacy=app.db.appMcpServers.create({name:'legacy-bypass',sourceType:'stdio',command:'not-executed',enabled:true});
  const implicit=spaces.createSpace({slug:'implicit',name:'Implicit',workspacePath:join(run,'implicit')});
  raw.prepare('UPDATE spaces SET stopped=1,updated_at=777 WHERE id=?').run(implicit.id);
  let notices=0;stopEvents=app.internalEventBus.subscribe('mcp.registry.changed',()=>{notices++;},{subscriberName:'mcp-default-proof'});
  for(const method of ['mcp.enablement.clearOverride','space.mcp.clearOverride']){
    assert.deepEqual(await hub.request(method,{scopeType:'space',scopeId:implicit.id,spaceId:implicit.id,serverId:legacy.id}),method==='space.mcp.clearOverride'?{ok:true}:{deleted:false});
    assert.equal(Object.hasOwn(spaces.getSpace(implicit.id)!.config??{},'toolSelectionDefaults'),false);
    assert.equal(spaces.getSpace(implicit.id)!.updatedAt,777);assert.equal(notices,0);
  }
  raw.prepare('UPDATE spaces SET config=? WHERE id=?').run(JSON.stringify({toolSelectionDefaults:{version:1,choices:{[`mcp:${legacy.id}`]:{selected:true,aliases:['legacy-bypass']}}}}),implicit.id);
  app.db.mcpEnablement.setOverride('space',implicit.id,legacy.id,true);
  assert.deepEqual(await hub.request('mcp.enablement.clearOverride',{scopeType:'space',scopeId:implicit.id,serverId:legacy.id}),{deleted:true});
  assert.equal(selected(implicit.id,legacy.id),false);
  app.db.appMcpServers.delete(legacy.id);
  evidence.unchangedImportClearPreserved=true;evidence.canonicalMissingKeyRemainsOff=true;
  for(const method of ['mcp.enablement.setOverride','mcp.enablement.clearOverride'])await assert.rejects(hub.request(method,{scopeType:'space',scopeId:'missing-proof-space',serverId:server.id,enabled:true}),/Space not found: missing-proof-space/);
  assert.deepEqual(app.db.mcpEnablement.listForScope('space','missing-proof-space'),[]);
  evidence.contextualMissingSpace=true;
  await hub.request('mcp.registry.setEnabled',{id:server.id,enabled:true});
  assert.equal(selected(undefined),true);assert.equal(selected(fixtures[0].id),true);assert.equal(selected(fixtures[1].id),false);
  const empty=spaces.createSpace({slug:'empty-known',name:'Empty known',workspacePath:join(run,'empty-known')});
  for(const method of ['mcp.enablement.clearOverride','space.mcp.clearOverride']){
    raw.prepare('UPDATE spaces SET config=?,stopped=1 WHERE id=?').run(JSON.stringify({toolSelectionDefaults:{version:1,choices:{}}}),empty.id);
    await hub.request(method,{scopeType:'space',scopeId:empty.id,spaceId:empty.id,serverId:server.id});
    assert.equal(readDefault(empty.id).choices[`mcp:${server.id}`]?.selected,true);
  }
  evidence.knownGlobalClearInherited=true;
  await hub.request('mcp.enablement.setOverride',{scopeType:'space',scopeId:fixtures[1].id,serverId:server.id,enabled:true});
  assert.equal(selected(fixtures[1].id),true);
  assert.deepEqual(await hub.request('mcp.enablement.clearOverride',{scopeType:'space',scopeId:fixtures[1].id,serverId:server.id}),{deleted:true});
  assert.deepEqual(await hub.request('mcp.enablement.clearOverride',{scopeType:'space',scopeId:fixtures[1].id,serverId:server.id}),{deleted:false});
  await hub.request('space.mcp.setEnabled',{spaceId:fixtures[0].id,serverId:server.id,enabled:false});assert.equal(selected(fixtures[0].id),false);
  assert.deepEqual(await hub.request('space.mcp.clearOverride',{spaceId:fixtures[0].id,serverId:server.id}),{ok:true});
  assert.deepEqual(await hub.request('space.mcp.clearOverride',{spaceId:fixtures[0].id,serverId:server.id}),{ok:true});assert.equal(selected(fixtures[0].id),true);
  await hub.request('mcp.registry.update',{id:server.id,enabled:false});assert.equal(selected(undefined),false);
  const {server:other}=await hub.request<{server:{id:string}}>('mcp.registry.create',{name:'rpc-default-second',sourceType:'stdio',command:'not-executed',enabled:true});
  assert.equal(selected(undefined,other.id),true);
  const results=await Promise.allSettled([hub.request('mcp.registry.setEnabled',{id:server.id,enabled:true}),hub.request('mcp.registry.setEnabled',{id:other.id,enabled:false})]);
  assert.deepEqual(results.map(result=>result.status),['fulfilled','fulfilled']);assert.equal(selected(undefined),true);assert.equal(selected(undefined,other.id),false);
  notices=0;
  raw.exec("CREATE TRIGGER reject_mcp_default BEFORE UPDATE ON spaces BEGIN SELECT RAISE(ABORT,'synthetic RPC default failure'); END");
  const before=readDefault();
  await assert.rejects(hub.request('mcp.registry.update',{id:server.id,enabled:false}),/synthetic RPC default failure/);
  raw.exec('DROP TRIGGER reject_mcp_default');
  assert.deepEqual(readDefault(),before);assert.equal(app.db.appMcpServers.get(server.id)!.enabled,true);assert.equal(notices,0);
  const untouched=spaces.createSpace({slug:'untouched',name:'Untouched',workspacePath:join(run,'untouched')});raw.prepare('UPDATE spaces SET stopped=1,updated_at=1000 WHERE id=?').run(untouched.id);
  await hub.request('mcp.registry.update',{id:server.id,name:'renamed-rpc-default'});
  assert.equal(Object.hasOwn(spaces.getSpace(untouched.id)!.config??{},'toolSelectionDefaults'),false);assert.equal(spaces.getSpace(untouched.id)!.updatedAt,1000);
  await hub.request('mcp.registry.delete',{id:other.id});assert.equal(selected(undefined,other.id),false);
  await assert.rejects(hub.request('mcp.registry.create',{name:'hyperneo-operations',sourceType:'stdio',command:'not-executed'}),/reserved/);
  await app.sessionManager.interruptInMemorySession(sessionId);
  const session=(await hub.request<{session:Session}>('session.get',{sessionId})).session;assert.deepEqual(session.config.toolSelection,original);assert.deepEqual(session.config.sdkToolsPreset,['Read']);
  assert.equal((await hub.request<{state:string}>('session.getToolInventory',{sessionId})).state,'not_running');assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name),['navigate']);
  evidence.registryCrudAndIntent=true;evidence.bothSpaceApis=true;evidence.repeatedClear=true;evidence.parallelToggles=true;evidence.rollbackWithoutNotification=true;evidence.absentTemplatePreserved=true;evidence.frozenSessionPreserved=true;
  evidence.defaults=readDefault();evidence.original=original;evidence.sessionId=sessionId;
} finally {stopEvents();await transport?.close();await app?.cleanup();await client.close();await mcp.close();writeFileSync(join(run,'evidence/mcp-default-writes.json'),JSON.stringify(evidence,null,2));}
const restarted=await createDaemonApp({config:{...getConfig({host:'127.0.0.1',port:0,dbPath:join(run,'data/daemon.db'),workspaceRoot:join(run,'workspace')}),disableWorktrees:true,disableGoalProcessing:true},verbose:false});
const hub2=new MessageHub({defaultSessionId:'global'});const connection=connect(restarted.server.port);hub2.registerTransport(connection);
try {assert.notEqual(restarted.server.port,8399);await connection.initialize();assert.deepEqual((await hub2.request<{session:Session}>('session.get',{sessionId:evidence.sessionId})).session.config.toolSelection,evidence.original);const settings=captureToolPreferenceRow(restarted.db.getDatabase(),{table:'global_settings',id:1});assert.deepEqual(JSON.parse(String(settings.row!.settings)).toolSelectionDefaults,evidence.defaults);evidence.restartRetainedDefaults=true;evidence.pass=true;console.log('PASS MCP default RPC wiring: registry CRUD, both Space APIs, repeated clear, concurrent toggles, rollback/no notification, frozen session and restart; no SDK/UI flip');}
finally {await connection.close();await restarted.cleanup();writeFileSync(join(run,'evidence/mcp-default-writes.json'),JSON.stringify(evidence,null,2));}
