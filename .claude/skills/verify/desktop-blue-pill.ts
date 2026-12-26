import { fixtureEndpoint } from '../../../packages/daemon/tests/unit/1-core/desktop/fixture-endpoint.ts';
import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type ContextInfo, MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']) assert(!process.env[name]);
mkdirSync(join(run, 'data/desktop'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin', 'gh'));
chmodSync(join(run, 'bin', 'gh'), 0o755);

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const startDaemon = () => createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
let app = await startDaemon();
const mode = process.argv.at(-2);
assert(mode && ['turn-end', 'restart-before', 'restart-after', 'missing', 'interrupt', 'reset', 'notice', 'gate', 'early-gate', 'gated-missing', 'compact-gate', 'room', 'stall', 'stall-undelivered'].includes(mode));

const model = 'blue-pill-proof';
const task = 'Inspect the support queue window for the red badge.';
const note = 'The queue opened. Check the lower pane for the badge next.';
const heading = 'Handoff from your earlier context';
const notice = 'Context is 70% full. Finish the step you are on, then call `blue_pill` with a handoff note (task, where you got to, next step) and end your turn.';
const denial = 'Context is nearly full. Call blue_pill with your handoff (task, progress, next step) before any other tool.';
const earlyGate = mode === 'early-gate';
const gatedMissing = mode === 'gated-missing';
const compactGate = mode === 'compact-gate';
const missingBrief = mode === 'missing' || gatedMissing;
const thresholdMode = mode === 'notice' || mode === 'gate' || earlyGate || gatedMissing || compactGate;
const room = mode === 'room';
const undelivered = mode === 'stall-undelivered';
const stall = mode === 'stall' || undelivered;
const contextWindow = earlyGate ? 80_000 : 200_000;
const originalTaskTokens = earlyGate ? 30_000 : mode === 'gate' || gatedMissing || compactGate ? 155_000 : room ? 20 : 141_000;
const roomLeft = 'This context still has room';
const stalled = 'Handoffs are repeating';
const stallReport = 'The desktop worker kept handing off';
const probe = 'BLUE_PILL_PROBE_ABOVE_GATE';
const compactTrigger = 'BLUE_PILL_COMPACTION_TRIGGER';
const afterCompact = 'BLUE_PILL_PROBE_AFTER_COMPACTION';
const listWindows = 'mcp__desktop__list_windows';
const thresholdResults: string[] = [];
const followUp = 'BLUE_PILL_QUEUED_FOLLOW_UP';
const dispatchCommitted = Promise.withResolvers<void>();
const finishOldTurn = Promise.withResolvers<void>();
const releaseNoticeDelivery = Promise.withResolvers<void>();
type Block = { type: string; text?: string; content?: unknown; tool_use_id?: string };
type Message = { role: string; content: string | Block[] };
const modelLog: { last: string; tools: string[]; messages: Message[] }[] = [];
let toolResult = '';
let callId = 0;
let summaries = 0;
let roomAsks = 0;
let savedHandoffs = 0;
let archiveNeo = () => {};
let postCompactionToolId: string | undefined;
let postCompactionResult: string | undefined;

const mock = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path.endsWith('/models')) return Response.json({ data: [{ id: model, type: 'model' }] });
  if (path.endsWith('/count_tokens')) {
    const payload = await request.text();
    const originalTask = summaries === 0 && payload.includes(task) && (stall || !payload.includes(heading));
    if (originalTask && mode === 'notice') await dispatchCommitted.promise;
    const inputTokens = originalTask ? originalTaskTokens : 20;
    return Response.json({ input_tokens: inputTokens });
  }
  if (!path.endsWith('/messages')) return Response.json({});
  const body = await request.json() as { stream?: boolean; tools?: { name: string }[]; messages?: Message[] };
  const messages = body.messages ?? [];
  const tools = (body.tools ?? []).map(({ name }) => name);
  const user = messages.filter((m) => m.role === 'user').at(-1);
  const last = typeof user?.content === 'string' ? user.content : user?.content.map((part) => part.text ?? '').join('') ?? '';
  const result = typeof user?.content === 'string' ? undefined : user?.content.find((part) => part.type === 'tool_result');
  const summary = compactGate && last.includes('detailed summary of the conversation');
  let reply = 'No response requested.';
  let inputTokens = 20;
  let plan: { tool?: string; input?: unknown } = {};
  if (summary) {
    summaries++;
    reply = '<analysis>The current context is large.</analysis><summary>Resume the support queue inspection.</summary>';
  } else if (body.stream && tools.includes('mcp__desktop__report')) {
    modelLog.push({ last, tools, messages });
    if (thresholdMode) {
      if (result) {
        const content = JSON.stringify(result.content);
        thresholdResults.push(content);
        if (postCompactionToolId && result.tool_use_id === postCompactionToolId) postCompactionResult = content;
        if (content.includes('Saved. End your turn now')) {
          toolResult = content;
          await finishOldTurn.promise;
        } else if (thresholdResults.length === 1 && !compactGate) {
          plan = { tool: 'mcp__desktop__blue_pill', input: { note } };
        } else if (gatedMissing && content.includes('The dispatched brief could not be identified')) {
          toolResult = content;
          await finishOldTurn.promise;
          plan = { tool: listWindows, input: {} };
        }
      } else if (last.includes(notice) || last.includes(probe) || last.includes(followUp) || last.includes(compactTrigger) || last.includes(afterCompact)) {
        plan = { tool: listWindows, input: {} };
        if (compactGate && last.includes(compactTrigger)) inputTokens = 190_000;
      } else if (last.includes(task) && !last.includes(heading)) {
        await dispatchCommitted.promise;
      }
    } else if (result) {
      toolResult = JSON.stringify(result.content);
      if (undelivered && toolResult.includes('Saved. End your turn now') && ++savedHandoffs === 3) archiveNeo();
      if (!room && !stall) await finishOldTurn.promise;
    } else if (last.includes(notice) || (room && last.includes(task) && ++roomAsks <= 3)) {
      plan = { tool: 'mcp__desktop__blue_pill', input: { note } };
    } else if (last.includes(task) && !last.includes(heading)) {
      await dispatchCommitted.promise;
    }
  }
  const id = `toolu_blue_pill_${++callId}`;
  if (plan.tool && last.includes(afterCompact)) postCompactionToolId = id;
  const usage = { input_tokens: inputTokens, output_tokens: 5 };
  const block = plan.tool ? { type: 'tool_use', id, name: plan.tool, input: {} } : { type: 'text', text: '' };
  const stopReason = plan.tool ? 'tool_use' : 'end_turn';
  const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: reply }], stop_reason: stopReason, stop_sequence: null, usage };
  if (!body.stream) return Response.json(message);
  const event = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  return new Response([
    event('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: block }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: plan.tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(plan.input) }
      : { type: 'text_delta', text: reply } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }),
    event('message_stop', { type: 'message_stop' }),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
} });

const host = createServer((socket) => socket.end('{"ok":false,"error":"Desktop worker is stopped"}\n'));
function connectDaemon() {
  assert(![8399, 8499].includes(app.server.port));
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    createSocket: (url) => createLocalSocket(url),
  });
  hub.registerTransport(transport);
  return { hub, transport };
}
let { hub, transport } = connectDaemon();
async function restart() {
  await transport.close();
  await app.cleanup();
  app = await startDaemon();
  ({ hub, transport } = connectDaemon());
  await transport.connect();
}
const until = async <T>(what: string, read: () => T | undefined | false, ms = 30_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await delay(250);
  }
};
const evidence: Record<string, unknown> = {};
try {
  host.listen(fixtureEndpoint(join(run, 'data')));
  await once(host, 'listening');
  await transport.connect();
  await hub.request('customEndpoints.add', { endpoint: {
    id: model, name: 'Synthetic local endpoint', type: 'anthropic-messages',
    baseUrl: `http://127.0.0.1:${mock.port}`, models: [{ id: model, name: 'Synthetic local model', capabilities: { toolUse: true, maxContextTokens: contextWindow } }],
  } });
  await hub.request('models.list', { forceRefresh: true });
  await hub.request('settings.global.update', { updates: {
    coordinatorMode: false,
    desktopControlModels: [{ provider: `custom:${model}`, model }],
  } });
  const sql = app.db.getDatabase();
  const now = new Date().toISOString();
  const root = `neo:${crypto.randomUUID()}`;
  const modelConfig = { model, provider: `custom:${model}` as const };
  sql.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', ?, ?, ?, 'active', ?, '{}')").run(root, run, now, now, JSON.stringify(modelConfig));
  new NeoRepository(sql).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  archiveNeo = () => { sql.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(root); };
  const registry = app.sessionManager.getOperationRegistry();
  const neo = createOperationMcpHandler(registry, () => ({ sessionId: root, role: 'neo' }));
  const fromNeo = async (name: string, input: Record<string, unknown>) =>
    JSON.parse((await neo({ name, input: withTodoOperationWork(name, input) })).content[0].text);
  const asks = new NeoAskTodoRepository(sql);
  const todos = new NeoTodoSessionRepository(sql);
  const target = { verb: 'start', adapter: 'hyperneo', ...modelConfig, effort: 'medium', place: { machine: hostname(), folder: run, name: 'Synthetic workspace' } };
  const startTodo = async (title: string, instruction: string, desktopApps?: string[]) => {
    const ask = await fromNeo('neo.matter.propose', { title, sourcePlan: null, goal: false, request: instruction, ...(desktopApps ? { desktopApps } : {}) });
    const matter = await approveStandaloneProposal(asks, ask, (questionId) =>
      hub.request<{ ok: boolean }>('operation.invoke', {
        name: 'neo.question.answer', input: { questionId, answer: 'yes' },
      }));
    const added = await fromNeo('neo.todo.add', {
      askId: matter.id, title, instruction, plan: false, after: [], target,
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence', 'never') } },
      ...(desktopApps ? { desktopApps } : {}),
    });
    assert(added.ok && added.todo, JSON.stringify(added));
    return added.todo.id as string;
  };

  const contextUpdates: { sessionId: string; contextInfo: ContextInfo }[] = [];
  const compacted = new Set<string>();
  if (thresholdMode) {
    app.internalEventBus.subscribe('context.updated', (update) => { contextUpdates.push(update); },
      { subscriberName: 'verify.blue-pill-context' });
    app.internalEventBus.subscribe('session.compacted', ({ sessionId }) => { compacted.add(sessionId); },
      { subscriberName: 'verify.blue-pill-compaction' });
    evidence.contextUpdates = contextUpdates;
  }
  const todoId = await startTodo('Inspect support queue', task, ['com.apple.calculator']);
  const worker = await until('desktop worker dispatch', () => todos.readRef(todoId) ?? undefined);
  const receipt = await until('committed dispatch receipt', () => todos.readSent(todoId)?.receipt);
  const initial = await until('initial desktop model request', () => modelLog.find((request) => request.last.includes(task)));
  const session = () => app.sessionManager.getCachedSession(worker.id);
  assert(await app.sessionManager.getSessionAsync(worker.id));
  const oldSdkId = session()?.getSessionData().sdkSessionId;
  assert(oldSdkId);
  assert(initial.tools.includes('mcp__desktop__blue_pill'), 'desktop worker must expose blue_pill');
  if (missingBrief)
    sql.prepare('UPDATE neo_todo_sessions SET sent_receipt = NULL WHERE todo_id = ?').run(todoId);
  if (mode === 'notice') {
    const queue = session()!.messageQueue;
    queue.overrideTimeoutMsForTest(100);
    queue.setDeliveryGate(releaseNoticeDelivery.promise);
  }
  dispatchCommitted.resolve();

  if (thresholdMode) {
    const sample = (matches: (info: ContextInfo) => boolean) => contextUpdates.find(
      ({ sessionId, contextInfo }) => sessionId === worker.id && matches(contextInfo)
    )?.contextInfo;
    if (mode === 'notice') {
      evidence.noticeUsage = await until('reported notice-level usage', () =>
        sample(({ totalUsed }) => totalUsed >= 140_000 && totalUsed < 147_000)
      );
      await delay(250);
      assert(!modelLog.some(({ last }) => last.includes(notice)));
      session()!.messageQueue.overrideTimeoutMsForTest(30_000);
      releaseNoticeDelivery.resolve();
      await until('the delayed notice in the SDK model request', () =>
        modelLog.find(({ last }) => last.includes(notice))
      );
      const allowed = await until('allowed tool call after notice', () => thresholdResults[0]);
      assert(!allowed.includes(denial) && /desktop|worker/i.test(allowed), allowed);
    } else {
      evidence.gateUsage = await until('reported gate-level usage', () =>
        sample(({ totalUsed, totalCapacity, sdkAutoCompactThreshold }) =>
          sdkAutoCompactThreshold !== undefined &&
          totalUsed >= sdkAutoCompactThreshold - 20_000 &&
          totalUsed < sdkAutoCompactThreshold &&
          totalCapacity === contextWindow &&
          totalUsed < contextWindow * (earlyGate ? 0.7 : 0.85)
        )
      );
      const trigger = await hub.request<{ messageId: string }>('message.send', {
        sessionId: worker.id, content: probe,
      });
      assert(trigger.messageId);
      const refused = await until('SDK tool result from the context gate', () => thresholdResults[0]);
      assert(refused.includes(denial), refused);
    }
  }

  if (compactGate) {
    const trigger = await hub.request<{ messageId: string }>('message.send', {
      sessionId: worker.id, content: compactTrigger,
    });
    assert(trigger.messageId);
    await until('SDK auto-compaction boundary', () => compacted.has(worker.id));
    assert.equal(summaries, 1);
    const next = await hub.request<{ messageId: string }>('message.send', {
      sessionId: worker.id, content: afterCompact, deliveryMode: 'defer',
    });
    assert(next.messageId);
    const allowed = await until('allowed tool after SDK compaction', () => postCompactionResult);
    assert(!allowed.includes(denial) && /desktop|worker/i.test(allowed), allowed);
    assert.equal(app.db.getSession(worker.id)?.sdkSessionId, oldSdkId);
    console.log('desktop-blue-pill PASS mode=compact-gate compact=1 allowed=1 same_sdk=1');
  } else if (room) {
    await until('refused handoff', () => toolResult.includes(roomLeft));
    await until('idle worker', () => session()?.getProcessingState().status === 'idle');
    await delay(2_000);
    assert(!modelLog.some(({ last }) => last.includes(heading)));
    assert.equal(app.db.getSession(worker.id)?.sdkSessionId, oldSdkId);
    assert.equal(app.db.getSession(worker.id)?.metadata.pendingHandoff, undefined);
    console.log('desktop-blue-pill PASS mode=room refusal=1 resume=0 same_sdk=1');
  } else if (undelivered) {
    await until('unreported stop', () => toolResult.includes('Neo could not be told'), 90_000);
    await until('idle worker', () => session()?.getProcessingState().status === 'idle');
    assert.equal(app.db.getSDKMessageRepo().getUserMessages(worker.id).filter(({ content }) => content.includes(heading)).length, 3);
    console.log('desktop-blue-pill PASS mode=stall-undelivered handoffs=3 refusal=1 reported=0 idle=1');
  } else if (stall) {
    await until('stopped handoff loop', () => toolResult.includes(stalled), 90_000);
    await until('idle worker', () => session()?.getProcessingState().status === 'idle');
    await delay(2_000);
    const resumes = new Set(modelLog.filter(({ last }) => last.includes(heading)).map(({ messages }) => JSON.stringify(messages[0]))).size;
    const handoffs = app.db.getSDKMessageRepo().getUserMessages(worker.id).filter(({ content }) => content.includes(heading)).length;
    const reported = () => JSON.stringify([
      sql.prepare('SELECT report FROM neo_todos WHERE id = ?').all(todoId),
      app.db.getSDKMessageRepo().getUserMessages(root),
      sql.prepare('SELECT payload FROM job_queue WHERE payload LIKE ?').all(`%${stallReport}%`),
    ]);
    await until('the stall report to Neo', () => reported().includes(stallReport));
    evidence.stall = { resumes, handoffs, reported: JSON.parse(reported()) };
    assert.equal(handoffs, 3);
    console.log(`desktop-blue-pill PASS mode=stall handoffs=${handoffs} refusal=1 reported=1 idle=1`);
  } else {
    await until('blue_pill reply', () => toolResult || undefined);
    if (missingBrief) {
      assert.match(toolResult, /The dispatched brief could not be identified/);
    } else {
      assert.match(toolResult, /Saved. End your turn now/);
      assert(app.db.getSession(worker.id)?.metadata.pendingHandoff);
    }
    const follow = await hub.request<{ messageId: string }>('message.send', {
      sessionId: worker.id, content: followUp, deliveryMode: 'defer',
    });
    assert(follow.messageId);
    evidence.queuedInput = follow;
    assert(!modelLog.some(({ last }) => last.includes(followUp)));

    if (mode === 'interrupt') {
      const interrupted = Promise.withResolvers<void>();
      const unsubscribe = app.internalEventBus.subscribe(
        'agent.interrupted',
        () => interrupted.resolve(),
        { sessionId: worker.id, subscriberName: 'verify.blue-pill-interrupt' }
      );
      try {
        const result = await hub.request<{ accepted: boolean }>('client.interrupt', { sessionId: worker.id });
        assert(result.accepted);
        let finished = false;
        void interrupted.promise.then(() => { finished = true; });
        await until('interrupt completion', () => finished);
      } finally {
        unsubscribe();
      }
    } else if (mode === 'reset') {
      const result = await hub.request<{ success: boolean }>('session.resetQuery', { sessionId: worker.id });
      assert(result.success, JSON.stringify(result));
      evidence.afterReset = {
        processing: session()?.getProcessingState().status,
        pendingInMemory: !!session()?.getSessionData().metadata.pendingHandoff,
        pendingInDb: !!app.db.getSession(worker.id)?.metadata.pendingHandoff,
      };
    } else if (mode === 'restart-before') {
      await restart();
      finishOldTurn.resolve();
    } else {
      if (mode === 'restart-after') {
        sql.exec(`CREATE TRIGGER retain_pending_handoff BEFORE UPDATE OF metadata ON sessions
          WHEN json_extract(OLD.metadata, '$.pendingHandoff') IS NOT NULL
            AND json_extract(NEW.metadata, '$.pendingHandoff') IS NULL
          BEGIN SELECT RAISE(ABORT, 'synthetic interruption before handoff settlement'); END`);
      }
      finishOldTurn.resolve();
    }

    if (missingBrief) {
      const queued = await until('queued follow-up in the original context', () => modelLog.find(({ last }) => last.includes(followUp)));
      assert(JSON.stringify(queued.messages).includes('toolu_blue_pill_'));
      assert.equal(app.db.getSession(worker.id)?.sdkSessionId, oldSdkId);
      assert.equal(app.db.getSession(worker.id)?.metadata.pendingHandoff, undefined);
      assert(!modelLog.some(({ last }) => last.includes(heading)));
      if (gatedMissing) {
        const allowed = await until('allowed tool after refused handoff', () => thresholdResults[2]);
        assert(!allowed.includes(denial) && /desktop|worker/i.test(allowed), allowed);
        const allowedOnFollowUp = await until('allowed tool on follow-up', () => thresholdResults[3]);
        assert(!allowedOnFollowUp.includes(denial) && /desktop|worker/i.test(allowedOnFollowUp), allowedOnFollowUp);
      }
      console.log(`desktop-blue-pill PASS mode=${mode} refusal=1 resume=0 same_sdk=1`);
    } else {
      const resumed = await until('fresh model request', () => modelLog.find(({ last }) => last.includes(heading)));
      assert(resumed.last.startsWith(initial.last), 'resume must start with the exact dispatched brief');
      assert(resumed.last.includes(note));
      assert(resumed.last.includes('Take a screenshot first and check whether your last action finished.'));
      assert(!JSON.stringify(resumed.messages).includes('toolu_blue_pill_'), 'old SDK tool context reached the new SDK conversation');
      const newSdkId = await until('new SDK conversation', () => {
        const id = app.db.getSession(worker.id)?.sdkSessionId;
        return id && id !== oldSdkId ? id : undefined;
      });
      if (mode === 'restart-after') {
        await until('consumed resume while the handoff is still pending', () => {
          const pending = app.db.getSession(worker.id)?.metadata.pendingHandoff;
          return pending && app.db.getSDKMessageRepo().getDeliveryContent(worker.id, pending.resumeId)?.sendStatus === 'consumed';
        });
        assert(!modelLog.some(({ last }) => last.includes(followUp)));
        sql.exec('DROP TRIGGER retain_pending_handoff');
        await restart();
      }
      const queued = await until('queued work delivered after resume', () => modelLog.find(({ last }) => last.includes(followUp)));
      assert(modelLog.indexOf(queued) > modelLog.indexOf(resumed));
      if (thresholdMode) {
        const allowedAgain = await until('allowed tool call in the fresh context', () => thresholdResults[2]);
        assert(!allowedAgain.includes(denial) && /desktop|worker/i.test(allowedAgain), allowedAgain);
        const notices = modelLog.filter(({ last }) => last.includes(notice)).length;
        assert.equal(notices, mode === 'notice' ? 1 : 0);
        assert(!compacted.has(worker.id), 'desktop worker compacted during the threshold journey');
        console.log(`desktop-blue-pill threshold mode=${mode} notices=${notices} denied=${mode === 'notice' ? 0 : 1} fresh_allowed=1 compact=0`);
      }
      const recoveredTodos = new NeoTodoSessionRepository(app.db.getDatabase());
      assert.equal(recoveredTodos.readRef(todoId)?.id, worker.id);
      assert.equal(recoveredTodos.readSent(todoId)?.receipt?.inputId, receipt.inputId);
      assert.equal(modelLog.filter(({ last }) => last.includes(heading)).length, 1);
      const workerSession = app.db.getSession(worker.id);
      assert.equal(workerSession?.sdkSessionId, newSdkId);
      assert.equal(workerSession?.metadata.pastSdkSessionIds?.includes(oldSdkId), true);
      assert.equal(workerSession?.metadata.pendingHandoff, undefined);
      Object.assign(evidence, { worker, receipt, oldSdkId, newSdkId });
      console.log(`desktop-blue-pill PASS mode=${mode} resume=1 queued_followup=1 same_todo=1 sdk_rotation=1`);
    }
  }
} finally {
  dispatchCommitted.resolve();
  finishOldTurn.resolve();
  releaseNoticeDelivery.resolve();
  writeFileSync(join(run, 'evidence/desktop-blue-pill.json'), JSON.stringify({ ...evidence, toolResult, thresholdResults, summaries, modelLog }, null, 2));
  await transport.close();
  await app.cleanup();
  host.close();
  await mock.stop(true);
}
process.exit(0);
