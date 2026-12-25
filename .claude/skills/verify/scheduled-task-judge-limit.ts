import assert from 'node:assert/strict';
import { mock } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { setModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { AnthropicProvider } from '../../../packages/daemon/src/lib/providers/anthropic-provider.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';
import { JobQueueProcessor, type JobHandler } from '../../../packages/daemon/src/storage/job-queue-processor.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { Provider } from '../../../packages/shared/src/provider/index.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence', 'home/.codex']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'home/.codex/state_5.sqlite'), '');
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

const clock = Date.now;
let now: number | null = null;
const evidence: Record<string, unknown> = {};
let limit: string | null = null;
let judged = 0;
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: (request: { options: { systemPrompt?: { append?: string } } }) => {
    if (!request.options.systemPrompt?.append?.includes('cheapest eligible line'))
      throw new Error('Worker turns are disabled');
    judged++;
    const usage = { input_tokens: 100, output_tokens: 10 };
    const text = limit ?? JSON.stringify({ line: 1, reason: 'Stub judge pick' });
    return (async function* () {
      yield { type: 'assistant', ...(limit ? { error: 'rate_limit' } : {}), message: { content: [{ type: 'text', text }], usage } };
    })();
  },
}));

const handlers = new Map<string, JobHandler>();
const register = JobQueueProcessor.prototype.register;
JobQueueProcessor.prototype.register = function (queue, handler, options) {
  handlers.set(queue, handler);
  return register.call(this, queue, handler, options);
};
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
try {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  await app.settingsManager.updateGlobalSettings({ neo: { packs: ['coding', 'model-routing'] }, judgeModel: { provider: 'anthropic', model: 'claude-sonnet-5-5' } });
  getProviderRegistry().register({ id: 'anthropic', isAvailable: async () => true, getModels: async () => [], buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }) } as unknown as Provider);
  setModelsCache(new Map([['global', new AnthropicProvider({}).convertSdkModels([{ value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'sonnet', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }])]]));
  const url = `ws://127.0.0.1:${app.server.port}/ws`;
  transport = new WebSocketClientTransport({ url, autoReconnect: false, createSocket: (at) => createLocalSocket(at, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport);
  await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  const db = app.db.getDatabase();
  const owner = (await call('neo.open')).sessionId;
  const created = await call('schedule.reminder.create', { owner, requestId: crypto.randomUUID(), note: 'Daily scan', task: true, cadence: { kind: 'cron', cron: '0 7 * * *', timezone: 'UTC' } });
  assert(created.ok, JSON.stringify(created));
  const due = db.prepare("SELECT id, next_run_at AS at, pending_job_id AS job FROM session_schedules WHERE source_kind = 'scheduled_task'").get() as { id: string; at: number; job: string };
  now = due.at;
  Date.now = () => now ?? clock();
  const resetAt = due.at + 600_000;
  limit = "You've hit your 5-hour limit · resets 7:10am (UTC)";
  const job = app.jobQueue.dequeue('sessionSchedule.fire', 10).find((item) => item.id === due.job);
  assert(job, 'The schedule job was not due');
  evidence.outcome = await handlers.get('sessionSchedule.fire')!(job);
  const read = () =>
    db.prepare('SELECT t.id, t.state, t.blocked_by AS blockedBy, t.blocked_reason AS blockedReason, t.wait_json AS wait, t.named, s.target FROM neo_todos t JOIN neo_todo_sessions s ON s.todo_id = t.id JOIN session_schedule_runs r ON r.message_id = t.id WHERE r.schedule_id = ?').get(due.id) as { id: string; state: string; blockedBy: string | null; blockedReason: string | null; wait: string; named: string; target: string };
  const sweep = () => handlers.get('neo.work.driver.refresh')!({ payload: {} } as Parameters<JobHandler>[0]);
  const refused = (evidence.refused = read());
  assert.equal(refused.blockedBy, 'waiting', JSON.stringify(refused));
  assert.match(refused.blockedReason ?? '', /^model_judge_failed: .*5-hour limit/);
  assert.equal(JSON.parse(refused.wait).reviewAt, resetAt + 60_000);
  now = resetAt - 1000;
  await sweep();
  assert.equal(judged, 1, 'The judge was asked again before the reset');
  assert.equal(read().blockedBy, 'waiting');
  limit = null;
  now = resetAt + 61_000;
  await sweep();
  const after = (evidence.after = read());
  assert.equal(judged, 2, 'The judge was not asked again after the reset');
  assert.equal(after.state, 'doing', JSON.stringify(after));
  assert.equal(JSON.parse(after.target).model, 'sonnet', JSON.stringify(after));
  assert.equal(JSON.parse(after.named).routing.rankedFirst.reason, 'Stub judge pick');
  console.log('PASS the scheduled todo waited for the usage reset, then picked a model and started by itself.');
} finally {
  Date.now = clock;
  writeFileSync(join(run, 'evidence/scheduled-task-judge-limit.json'), JSON.stringify(evidence, null, 2));
  await transport?.close();
  await app?.cleanup();
  JobQueueProcessor.prototype.register = register;
}
