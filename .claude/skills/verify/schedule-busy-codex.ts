import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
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
const receipt = { executionId: 'synthetic-execution', inputId: 'synthetic-input' };
const busy = { ok: false, reason: 'busy', detail: 'Codex thread status is unconfirmed.' };
const done = (state: string) => ({ ok: true, value: { ref: { adapter: 'codex-desktop', id: 'synthetic-thread' }, title: 'Synthetic thread', place: { machine: 'local', name: 'synthetic' }, status: 'done', lastActivityAt: 1, inputEvidence: state === 'observed' ? { receipt, state, exchange: [], exchangeCut: false } : { receipt, state } } });
const reads: unknown[] = [];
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
    return { entries: registry.entries, get: (name) => name === 'work.status' ? codex(registry.get(name), () => reads.shift()) : name === 'work.send' ? codex(registry.get(name), () => (sends++, { ok: true, value: { delivered: false, unconfirmed: true, receipt } })) : registry.get(name) };
  };
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport); await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  const db = app.db.getDatabase();
  const target = { adapter: 'codex-desktop', id: 'synthetic-thread' };
  const at = now + 600_000;
  const created = await call('schedule.session.create', { target, cadence: { kind: 'once', at }, note: 'Call the venue' });
  assert(created.ok, JSON.stringify(created));
  const id = created.schedule.id;
  const row = () => db.prepare('SELECT status, next_run_at, pending_job_id, last_outcome, delivery_receipt FROM session_schedules WHERE id = ?').get(id) as { status: string; next_run_at: number | null; pending_job_id: string | null; last_outcome: string | null; delivery_receipt: string | null };
  Date.now = () => now;
  const wake = async (...answers: unknown[]) => {
    reads.push(...answers);
    const current = row(); now = current.next_run_at!;
    const outcome = await fire!(app!.jobQueue.getJob(current.pending_job_id!)!);
    const result = { due: current.next_run_at!, outcome, ...row(), sends, unread: reads.length };
    (evidence.wakes as unknown[]).push(result);
    assert.equal(reads.length, 0, 'The scheduler skipped a status read');
    return result;
  };
  const skipped = await wake(busy);
  assert.deepEqual([skipped.last_outcome, skipped.status, skipped.sends], ['skipped_busy', 'active', 0]);
  const sent = await wake(done('pending'));
  assert.deepEqual([sent.last_outcome, sent.status, sent.sends], ['skipped_delivery_unconfirmed', 'active', 1]);
  assert.deepEqual(JSON.parse(sent.delivery_receipt!), receipt);
  const held = await wake(done('pending'), busy);
  assert.deepEqual([held.last_outcome, held.status, held.sends], ['skipped_delivery_unconfirmed', 'active', 1]);
  assert.deepEqual(JSON.parse(held.delivery_receipt!), receipt, 'A busy read dropped the saved receipt');
  const fired = await wake(done('pending'), done('observed'));
  assert.deepEqual([fired.last_outcome, fired.status, fired.sends, fired.next_run_at], ['fired', 'done', 1, null]);
  console.log(`PASS a busy Codex status skipped the wake, kept the receipt, and the reminder fired once when confirmed. ${run}/evidence/schedule-busy-codex.json`);
} finally {
  Date.now = clock;
  writeFileSync(join(run, 'evidence/schedule-busy-codex.json'), JSON.stringify(evidence, null, 2));
  await transport?.close(); await app?.cleanup();
  JobQueueProcessor.prototype.register = register;
}
