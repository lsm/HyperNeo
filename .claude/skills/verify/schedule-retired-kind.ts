import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { SessionScheduler } from '../../../packages/daemon/src/lib/scheduler/session-schedules.ts';
import { JobQueueProcessor, type JobHandler } from '../../../packages/daemon/src/storage/job-queue-processor.ts';
import type { OperationDefinition, OperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
mkdirSync(join(run, 'home/.codex'), { recursive: true });
writeFileSync(join(run, 'home/.codex/state_5.sqlite'), '');
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
let fire: JobHandler | undefined;
const register = JobQueueProcessor.prototype.register;
JobQueueProcessor.prototype.register = function (queue, handler, options) {
  if (queue === 'sessionSchedule.fire') fire = handler;
  return register.call(this, queue, handler, options);
};
const clock = Date.now;
let now = clock();
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown> = { wakes: [], codex: [] };
let sends = 0;
try {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableGoalProcessing: true, disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  assert(fire, 'The real daemon did not register its schedule handler');
  const manager = app.sessionManager;
  const real = manager.getOperationRegistry.bind(manager);
  const codex = (definition: OperationDefinition | undefined, answer: () => unknown) =>
    definition && ({ ...definition, execute: async (input, caller) => {
      const ref = (input as { ref?: { adapter?: string } }).ref;
      if (ref?.adapter !== 'codex-desktop') return definition.execute(input, caller);
      const value = answer();
      (evidence.codex as unknown[]).push({ name: definition.name, input, value });
      return value;
    } } satisfies OperationDefinition);
  manager.getOperationRegistry = (): OperationRegistry => {
    const registry = real();
    return { entries: registry.entries, get: (name) => name === 'work.send' ? codex(registry.get(name), () => (sends++, { ok: true, value: { delivered: true } })) : registry.get(name) };
  };
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport); await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  const db = app.db.getDatabase();
  const early = new SessionScheduler(db, app.jobQueue).create({ target: { adapter: 'codex-desktop', id: 'synthetic-thread' }, sourceKind: 'reminder', sourceId: 'due-before-neo', cadence: { kind: 'every', everyMs: 7 * 86_400_000 }, note: 'Check the weekly report', createdBySession: null }).id;
  const fireEarly = async () => {
    const due = db.prepare('SELECT next_run_at AS at, pending_job_id AS job FROM session_schedules WHERE id = ?').get(early) as { at: number; job: string };
    now = due.at;
    Date.now = () => now;
    const result = await fire!(app!.jobQueue.getJob(due.job)!);
    Date.now = clock;
    const after = db.prepare('SELECT status, next_run_at AS nextRunAt FROM session_schedules WHERE id = ?').get(early) as { status: string; nextRunAt: number | null };
    return { result, status: after.status, retryAfterMs: after.nextRunAt && after.nextRunAt - now };
  };
  const beforeNeo = await fireEarly();
  assert.deepEqual(beforeNeo, { result: { outcome: 'skipped_neo_unavailable' }, status: 'active', retryAfterMs: 60_000 });
  const root = (await call('neo.open')).sessionId;
  assert(root, 'Neo did not open');
  const afterNeo = await fireEarly();
  assert.deepEqual(afterNeo, { result: { outcome: 'source_gone' }, status: 'done', retryAfterMs: null });
  Object.assign(evidence, { beforeNeo, afterNeo });
  const refused = await call('schedule.session.create', { target: { adapter: 'hyperneo', id: root }, cadence: { kind: 'every', everyMs: 60_000 }, note: 'Release check' }).catch((error) => ({ error: String(error) }));
  assert.match(JSON.stringify(refused), /not_found|unknown|not found/i, JSON.stringify(refused));
  const id = new SessionScheduler(db, app.jobQueue).create({ target: { adapter: 'codex-desktop', id: 'synthetic-thread' }, sourceKind: 'reminder', sourceId: 'left-by-an-older-version', cadence: { kind: 'every', everyMs: 60_000 }, note: 'Check the rollout numbers', createdBySession: root }).id;
  const listed = await call('schedule.session.list', { scope: 'owner', target: { adapter: 'hyperneo', id: root } });
  assert.deepEqual(listed.schedules.map((item: { id: string; sourceLabel: string }) => [item.id, item.sourceLabel]), [[id, 'Check the rollout numbers']]);
  const reminded = await call('schedule.reminder.create', { owner: root, requestId: crypto.randomUUID(), note: 'Daily scan', task: true, cadence: { kind: 'cron', cron: '0 7 * * *', timezone: 'America/New_York' } });
  assert(reminded.ok, JSON.stringify(reminded));
  const row = () => db.prepare('SELECT status, next_run_at, pending_job_id, last_outcome FROM session_schedules WHERE id = ?').get(id) as { status: string; next_run_at: number | null; pending_job_id: string | null; last_outcome: string | null };
  Date.now = () => now;
  now = row().next_run_at!;
  const outcome = await fire!(app.jobQueue.getJob(row().pending_job_id!)!);
  const mail = db.prepare("SELECT payload FROM job_queue WHERE queue = 'mailbox' AND payload LIKE ?").all(`%schedule-ended:${id}%`) as { payload: string }[];
  Object.assign(evidence, { refused, listed, reminded, outcome, row: row(), mail, sends });
  assert.deepEqual(outcome, { outcome: 'source_gone' });
  assert.deepEqual(row(), { status: 'done', next_run_at: null, pending_job_id: null, last_outcome: 'source_gone' });
  assert.equal(sends, 0);
  assert.equal(mail.length, 1, 'Neo did not get exactly one notice');
  assert.match(mail[0].payload, /Check the rollout numbers/);
  console.log(`PASS conversation schedules cannot be created, a leftover one ended once with its note sent to Neo, and a scheduled task still saves. ${run}/evidence/schedule-retired-kind.json`);
} finally {
  Date.now = clock;
  writeFileSync(join(run, 'evidence/schedule-retired-kind.json'), JSON.stringify(evidence, null, 2));
  await transport?.close(); await app?.cleanup();
  JobQueueProcessor.prototype.register = register;
}
