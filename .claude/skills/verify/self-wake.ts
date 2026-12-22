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
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { AskUserQuestionHandler } from '../../../packages/daemon/src/lib/agent/ask-user-question-handler.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { SessionScheduleRepository } from '../../../packages/daemon/src/storage/repositories/session-schedule-repository.ts';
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

const permissionAsks: string[] = [];
const createCallback = AskUserQuestionHandler.prototype.createCanUseToolCallback;
AskUserQuestionHandler.prototype.createCanUseToolCallback = function (...args) {
  const callback = createCallback.apply(this, args);
  return (toolName, input, options) => {
    permissionAsks.push(toolName);
    return callback(toolName, input, options);
  };
};

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert(![8399, 8499].includes(app.server.port));

const model = 'self-wake-proof';
const desktopTask = 'Watch the support queue window.';
const ordinaryTask = 'Watch the build queue file.';
const desktopNote = 'Look at the support queue now.';
const ordinaryNote = 'Look at the build queue now.';
type Block = { type: string; text?: string; tool_use_id?: string; content?: unknown };
type Message = { role: string; content: string | Block[] };
type Call = { name: string; input: unknown };
const results = { desktop: [] as any[], ordinary: [] as any[] };
const wakes = { desktop: [] as number[], ordinary: [] as number[] };
const state = { desktopScheduleId: '', ordinaryScheduleId: '', ordinaryStep: 0, holdMs: 75_000 };
let callId = 0;

const ordinaryCalls = (): Call[] => [
  { name: 'schedule.self.create', input: { cadence: { kind: 'every', everyMs: 30_000 }, note: ordinaryNote } },
  { name: 'schedule.self.create', input: { cadence: { kind: 'cron', cron: '*/10 * * * * *' }, note: ordinaryNote } },
  { name: 'schedule.self.create', input: { cadence: { kind: 'every', everyMs: 60_000 }, note: ordinaryNote } },
  { name: 'schedule.self.create', input: { cadence: { kind: 'every', everyMs: 60_000 }, note: ordinaryNote } },
  { name: 'schedule.self.list', input: {} },
  { name: 'schedule.self.delete', input: { scheduleId: state.desktopScheduleId } },
];

const text = (content: Message['content']) =>
  typeof content === 'string' ? content : content.map((block) => block.text ?? '').join('\n');
const resultText = (block: Block) =>
  typeof block.content === 'string'
    ? block.content
    : (block.content as Block[]).map((part) => part.text ?? '').join('');

function decide(messages: Message[], tools: string[]): { tool?: string; input?: unknown; holdMs?: number } {
  const all = JSON.stringify(messages);
  const desktop = tools.includes('mcp__desktop__report') && all.includes(desktopTask);
  if (!desktop && !(all.includes('Worker delivery:') && all.includes(ordinaryTask))) return {};
  const last = messages.filter((message) => message.role === 'user').at(-1)!;
  const lastResult = typeof last.content === 'string' ? undefined : last.content.find((b) => b.type === 'tool_result');
  if (lastResult) {
    if (!desktop && state.ordinaryStep === 0) {
      return { tool: 'mcp__hyperneo-operations__invoke', input: ordinaryCalls()[state.ordinaryStep++] };
    }
    const raw = resultText(lastResult);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = { raw }; }
    results[desktop ? 'desktop' : 'ordinary'].push(parsed);
    if (desktop) return {};
    const next = ordinaryCalls()[state.ordinaryStep++];
    return next ? { tool: 'mcp__hyperneo-operations__invoke', input: next } : {};
  }
  const said = text(last.content);
  if (desktop) {
    if (said.includes(desktopNote)) {
      wakes.desktop.push(Date.now());
      if (wakes.desktop.length === 2) return { holdMs: state.holdMs };
      if (wakes.desktop.length === 3)
        return { tool: 'mcp__desktop__schedule_self_delete', input: { scheduleId: state.desktopScheduleId } };
      return {};
    }
    if (said.includes(desktopTask))
      return { tool: 'mcp__desktop__schedule_self_create', input: { cadence: { kind: 'every', everyMs: 60_000 }, note: desktopNote } };
    return {};
  }
  if (said.includes(ordinaryNote)) {
    wakes.ordinary.push(Date.now());
    return wakes.ordinary.length === 2
      ? { tool: 'mcp__hyperneo-operations__invoke', input: { name: 'schedule.self.delete', input: { scheduleId: state.ordinaryScheduleId } } }
      : {};
  }
  if (said.includes(ordinaryTask) && state.ordinaryStep === 0)
    return { tool: 'ToolSearch', input: { query: 'select:mcp__hyperneo-operations__invoke', max_results: 1 } };
  return {};
}

const desktopTools = Promise.withResolvers<string[]>();
const modelLog: unknown[] = [];
const mock = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path.endsWith('/models')) return Response.json({ data: [{ id: model, type: 'model' }] });
  if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 20 });
  if (!path.endsWith('/messages')) return Response.json({});
  const body = await request.json() as { stream?: boolean; tools?: { name: string }[]; messages?: Message[] };
  const messages = body.messages ?? [];
  const tools = (body.tools ?? []).map(({ name }) => name);
  if (body.stream && tools.includes('mcp__desktop__report')) desktopTools.resolve(tools);
  const plan = body.stream ? decide(messages, tools) : {};
  modelLog.push({ at: Date.now(), stream: !!body.stream, last: JSON.stringify(messages.filter((m) => m.role === 'user').at(-1) ?? null).slice(-300), plan: plan.tool ?? (plan.holdMs ? 'hold' : 'end'), tools });
  if (plan.holdMs) await delay(plan.holdMs);
  const id = `toolu_self_wake_${++callId}`;
  const usage = { input_tokens: 20, output_tokens: 5 };
  const block = plan.tool ? { type: 'tool_use', id, name: plan.tool, input: {} } : { type: 'text', text: '' };
  const reply = 'No response requested.';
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
    event('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage }),
    event('message_stop', { type: 'message_stop' }),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
} });

const host = createServer((socket) => socket.end('{"ok":false,"error":"desktop_busy"}\n'));
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  createSocket: (url) => createLocalSocket(url),
});
hub.registerTransport(transport);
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
    baseUrl: `http://127.0.0.1:${mock.port}`, models: [{ id: model, name: 'Synthetic local model', capabilities: { toolUse: true } }],
  } });
  await hub.request('models.list', { forceRefresh: true });
  const sql = app.db.getDatabase();
  const now = new Date().toISOString();
  const root = `neo:${crypto.randomUUID()}`;
  const modelConfig = { model, provider: `custom:${model}` as const };
  sql.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', ?, ?, ?, 'active', ?, '{}')").run(root, run, now, now, JSON.stringify(modelConfig));
  new NeoRepository(sql).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const registry = app.sessionManager.getOperationRegistry();
  const neo = createOperationMcpHandler(registry, () => ({ sessionId: root, role: 'neo' }));
  const fromNeo = async (name: string, input: Record<string, unknown>) =>
    JSON.parse((await neo({ name, input: withTodoOperationWork(name, input) })).content[0].text);
  const asks = new NeoAskTodoRepository(sql);
  const todos = new NeoTodoSessionRepository(sql);
  const schedules = new SessionScheduleRepository(sql);
  const target = { verb: 'start', adapter: 'hyperneo', ...modelConfig, effort: 'medium', place: { machine: hostname(), folder: run, name: 'Synthetic workspace' } };
  const startTodo = async (title: string, instruction: string, desktopApps?: string[]) => {
    const ask = await fromNeo('neo.matter.propose', { title, sourcePlan: null, request: instruction, ...(desktopApps ? { desktopApps } : {}) });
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
    return until(`${title} worker`, () => todos.readRef(added.todo.id) ?? undefined);
  };

  const desktopRef = await startTodo('Watch the support queue', desktopTask, ['com.apple.calculator']);
  const desktopSession = await app.sessionManager.getSessionAsync(desktopRef.id);
  assert.equal(desktopSession?.getSessionData().metadata.workerTemplate, 'worker.desktop');
  const tools = await desktopTools.promise;
  for (const name of ['schedule_self_create', 'schedule_self_list', 'schedule_self_delete'])
    assert(tools.includes(`mcp__desktop__${name}`), `desktop worker lacks ${name}: ${tools}`);
  const created = await until('desktop self-wake', () => schedules.getBySource('self_wake', desktopRef.id));
  await until('desktop create result', () => results.desktop.length >= 1);
  assert.equal(results.desktop[0].ok, true, JSON.stringify(results.desktop[0]));
  state.desktopScheduleId = created.id;
  assert.equal(created.target.id, desktopRef.id);
  assert.equal(created.createdBySession, desktopRef.id);
  assert.deepEqual(created.cadence, { kind: 'every', everyMs: 60_000 });
  assert.deepEqual(permissionAsks.filter((name) => name.includes('schedule_self')), []);
  console.log(`desktop worker created its self-wake provider=${desktopSession!.getSessionData().config.provider} permission_asks=0`);

  const ordinaryRef = await startTodo('Watch the build queue', ordinaryTask);
  await until('ordinary worker script', () => results.ordinary.length >= ordinaryCalls().length || results.ordinary.some((r) => 'raw' in r), 60_000);
  evidence.ordinaryResults = results.ordinary;
  assert(!results.ordinary.some((r) => 'raw' in r), JSON.stringify(results.ordinary));
  const ordinaryResults = results.ordinary.slice(0, 6);
  evidence.ordinaryResults = ordinaryResults;
  const reason = (value: any) => value?.ok === false ? value.reason : (value?.reason ?? value?.message ?? JSON.stringify(value));
  assert.match(reason(ordinaryResults[0]), /^invalid_cadence/, JSON.stringify(ordinaryResults[0]));
  assert.match(reason(ordinaryResults[1]), /^invalid_cadence/, JSON.stringify(ordinaryResults[1]));
  assert.equal(ordinaryResults[2].ok, true, JSON.stringify(ordinaryResults[2]));
  state.ordinaryScheduleId = ordinaryResults[2].schedule.id;
  assert.match(reason(ordinaryResults[3]), /^exists/, JSON.stringify(ordinaryResults[3]));
  assert.deepEqual(ordinaryResults[4].schedules.map((s: { id: string }) => s.id), [state.ordinaryScheduleId]);
  assert.match(reason(ordinaryResults[5]), /^not_found/, JSON.stringify(ordinaryResults[5]));
  assert(schedules.get(state.desktopScheduleId), 'the other worker deleted the desktop schedule');
  console.log(`ordinary worker gates PASS invalid_every=1 invalid_seconds_cron=1 created=1 exists=1 own_list=1 cross_delete_not_found=1 session=${ordinaryRef.id}`);

  const plainId = crypto.randomUUID();
  sql.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Plain session', ?, ?, ?, 'active', ?, '{}')").run(plainId, run, now, now, JSON.stringify(modelConfig));
  const plain = createOperationMcpHandler(registry, () => ({ sessionId: plainId, role: 'universal_read' }));
  const refused = JSON.parse((await plain({ name: 'schedule.self.create', input: { cadence: { kind: 'every', everyMs: 60_000 }, note: 'x' } })).content[0].text);
  evidence.plainRefusal = refused;
  assert.match(JSON.stringify(refused), /forbidden: only a started HyperNeo worker/);
  assert.equal(schedules.getBySource('self_wake', plainId), null);
  console.log('plain session refused PASS');

  await until('desktop delete after three wakes', () => !schedules.get(state.desktopScheduleId), 330_000);
  await until('ordinary delete after two wakes', () => !schedules.get(state.ordinaryScheduleId), 60_000);
  const after = { desktop: wakes.desktop.length, ordinary: wakes.ordinary.length };
  await delay(90_000);
  evidence.wakes = wakes;
  evidence.desktopResults = results.desktop;
  assert.equal(wakes.desktop.length, after.desktop, 'desktop worker woke after delete');
  assert.equal(wakes.ordinary.length, after.ordinary, 'ordinary worker woke after delete');
  assert.equal(wakes.desktop.length, 3);
  assert.equal(wakes.ordinary.length, 2);
  const gaps = wakes.desktop.slice(1).map((at, index) => Math.round((at - wakes.desktop[index]) / 1000));
  assert(gaps[0] >= 55 && gaps[0] <= 75, `first desktop gap ${gaps[0]}s`);
  assert(gaps[1] >= 110, `the busy due time did not skip: gap ${gaps[1]}s`);
  const busy = sql.prepare("SELECT outcome FROM session_schedule_runs WHERE outcome = 'skipped_busy'").all();
  assert(busy.length >= 1, 'no skipped_busy run recorded');
  const pending = sql.prepare("SELECT COUNT(*) AS n FROM job_queue WHERE queue = 'sessionSchedule.fire' AND status = 'pending'").get() as { n: number };
  assert.equal(pending.n, 0);
  assert.deepEqual(permissionAsks.filter((name) => name.includes('schedule_self')), []);
  evidence.desktopGapsSeconds = gaps;
  evidence.skippedBusy = busy.length;
  console.log(`self-wake PASS desktop_wakes=3 gaps_s=${gaps.join(',')} skipped_busy=${busy.length} ordinary_wakes=2 wakes_after_delete=0 pending_jobs=0`);
} finally {
  writeFileSync(join(run, 'evidence/self-wake.json'), JSON.stringify({ ...evidence, permissionAsks, modelLog }, null, 2));
  await transport.close();
  await new Promise<void>((done) => host.close(() => done()));
  await app.cleanup();
  await mock.stop(true);
}
process.exit(0);
