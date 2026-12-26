import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createWorkVerbOperations } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { readDriverOutcome } from '../../../packages/daemon/src/lib/neo/driver-work.ts';
import { neoPlanSubject, neoPlanSigned } from '../../../packages/daemon/src/lib/neo/todo-follow-up.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createNeoOperations, createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { neoTodoMoveWrites } from '../../../packages/daemon/src/storage/repositories/neo-todo-move-worker.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const folder = join(run, 'workspace');
writeFileSync(join(run,'bin/gh'), '#!/bin/sh\nexit 1\n', {mode:0o700});
mkdirSync(folder);
mkdirSync(join(run, 'evidence'));
globalThis.fetch = () => { throw new Error('External HTTP disabled'); };
const root = 'neo:' + crypto.randomUUID();
const place = { machine: hostname(), name: 'workspace', folder };
const target = { adapter: 'codex-desktop', provider: 'openai', model: 'gpt-6.3-astra', effort: 'medium' };
const starts: string[] = [];
const old = new Map<string, string>();
for (const phase of ['request', 'recovery']) {
  const app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: folder }), disableWorktrees: true }, verbose: false });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  try {
    const db = app.db.getDatabase();
    const { todos, todoSessions } = service;
    const production = app.sessionManager.getOperationRegistry();
    const adapter = {
      id: target.adapter, capabilities:['start'], identity: {fixedProvider:'openai', configurable:true},
      start: async (request) => {
        for (const key of ['model', 'effort', 'provider']) assert.equal(request[key], target[key]);
        assert.deepEqual(request.place, place);
        starts.push(phase);
        const ref = {adapter: target.adapter, id: 'replacement-' + phase};
        return {ok:true, value:{ref, place, title:request.title, status:'running', lastActivityAt:Date.now(), ...target, receipt:{executionId:ref.id,inputId:'opening'}}};
      },
    };
    service.workAdapters = () => [adapter];
    const start = createWorkVerbOperations({
      adapters: service.workAdapters, daemonName: hostname(), remote: {list: () => [], invoke: async () => {throw new Error('unexpected remote');}},
      acceptedTodo: id => !!todos.getTodo(id), isOpenTodo: id => !!todos.getTodo(id),
      workInputs: {
        accept: (id,from,to,message) => todoSessions.inputs.accept(id,from,to,message,Date.now()),
        recordOutcome: (id,to,outcome) => todoSessions.inputs.recordOutcome(id,readDriverOutcome(to,{kind:'completed',value:outcome}),Date.now()),
        recordFailure: (id,error) => {throw error;},
      },
    }).find(op => op.name === 'work.start')!;
    const move = createNeoOperations(service).find(op => op.name === 'neo.todo.retarget')!;
    const registry = createOperationRegistry(production.entries.map(op => op.name === start.name ? start : op.name === move.name ? move : op));
    app.sessionManager.setOperationRegistryProvider(() => registry);
    const handler = createOperationMcpHandler(() => registry, () => ({ sessionId: root, role: 'neo' }));
    const call = async (name, input) => {
      const reply = await handler({name, input});
      assert(!reply.isError, JSON.stringify(reply));
      return JSON.parse(reply.content[0].text);
    };
    if (phase === 'request') {
      db.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,'Neo',?,'2026-01-01','2026-01-01','active','{}','{}')").run(root, folder);
      service.repo.reserveBinding({sessionId:root, projectId:null,kind:'neo'});
      service.repo.conversationId();
      for (const id of ['request','recovery']) {
        const askId = 'ask-' + id;
        todos.openMatter({id:askId,sessionId:root,projectId:null,originMessageId:null,title:id,request:id,createdAt:1});
        const draft = {title:id, doneWhen:'Done', instruction:'Continue work', check:null,named:null,approvedAt:1};
        const plan = todos.addTodo('plan-'+id, askId, {...draft,plan:true,deliveryScope:'implementation'},1);
        const step = todos.addTodo(id,askId,{...draft,dependsOn:[plan.id]},2);
        const subject = neoPlanSubject(plan,[step],'signed');
        const card = todos.askQuestion('card-'+id,askId,{text:'Approve',kind:'choice',options:['Sign'],noLabel:null,yesLabel:null,cause:'plan-signoff',todoId:plan.id,todos:[id],subject:{...subject,attempt:'check'}},3);
        assert(todos.answerQuestion(card,'Sign','button',4));
        todos.updateTodo(plan,{state:'done',finishedAt:5},5);
        const session = crypto.randomUUID();
        old.set(id,session);
        db.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata,type,processing_state) VALUES (?,'Cut off',?,'2026-01-01','2026-01-01','active','{}','{}','worker',?)").run(session,folder,JSON.stringify({status:'interrupted',reason:'restart',messageId:'held'}));
        const fromRef = {adapter:'hyperneo',id:session};
        todoSessions.create(id,{verb:'start',adapter:'hyperneo',provider:'opencode',model:'deepseek',effort:'high',place});
        todoSessions.recordRef(id,fromRef,6);
        todos.updateTodo(step,{state:'doing',startedAt:6},6);
        for (const messageUuid of ['held','ordinary','restart-recovery:later']) app.jobQueue.enqueue({queue:'message_delivery',payload:{sessionId:session,messageUuid},runAt:Date.now()+86400000});
        app.jobQueue.enqueue({queue:'mailbox',payload:{to:{kind:'session',sessionId:session},messageUuid:'restart-recovery:later'},runAt:Date.now()+86400000});
        if (id === 'request') {
          const invalid = await call('neo.todo.retarget',{todoId:id,fromRef,target:{...target,provider:'other'}});
          assert.equal(invalid.ok,false);
          assert.match(invalid.reason,/identity_required/);
          await app.db.duringRestartRecovery([session], async () => {
            assert.equal((await call('work.stop',{ref:fromRef})).value.stopped,false);
          });
          assert.equal((await call('work.status',{ref:fromRef})).value.status,'queued');
          const result = await call('neo.todo.retarget',{todoId:id,fromRef,target});
          assert(result.ok,JSON.stringify(result));
          await call('neo.todo.retarget',{todoId:id,fromRef,target});
        } else await app.db.gateway.call(neoTodoMoveWrites,'claim',id,fromRef,Date.now(),target);
      }
    } else {
      await service.todoRunner.recoverMoves();
      await service.todoRunner.recoverMoves();
    }
    assert.deepEqual(starts,phase === 'request' ? ['request'] : ['request','recovery'],JSON.stringify(todos.getTodo(phase)));
    const step = todos.getTodo(phase)!;
    const plan = todos.getTodo('plan-'+phase)!;
    assert(neoPlanSigned({plan:true,todo:plan,steps:[step],cards:todos.listQuestions(step.askId)},'signed'));
    assert.equal(step.state,'doing');
    assert.deepEqual(todoSessions.get(phase),{verb:'start',...target,place});
    assert.deepEqual(todoSessions.readRef(phase),{adapter:target.adapter,id:'replacement-'+phase});
    for (const id of starts) {
      const ref = {adapter:'hyperneo',id:old.get(id)};
      assert.equal((await call('work.status',{ref})).value.status,'stopped');
      assert.equal(app.db.getJobQueueRepo().activeMailboxMessageUuids(ref.id).size,0);
      assert.deepEqual([...app.db.getJobQueueRepo().activeDeliveryMessageUuids(ref.id)],['ordinary']);
    }
    const read = await call('neo.todo.read',{todoId:phase});
    assert.equal(read.startConfiguration.requestedModel,target.model);
    writeFileSync(join(run,'evidence',phase+'.json'),JSON.stringify(read));
    console.log('PASS',phase,'starts',starts.length,'signed=true held=0 ordinary=1');
  } finally {
    await service.dispose();
    await app.cleanup();
  }
}
