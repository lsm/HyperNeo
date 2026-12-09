import { prOwnerInputs } from './pr-owner-inputs.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { createCodingPack } from '../../../packages/daemon/src/lib/neo/packs/coding/pack.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingPrEventRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrSweepRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-sweep.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';

const run = resolve(process.argv[2]), repo = 'synthetic/terminal', worker = 'synthetic-terminal-owner';
assert.equal(process.env.NODE_ENV, 'test'); assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data')); assert(!existsSync(join(run, 'data')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.equal(process.env[key], undefined);
for (const part of ['bin', 'evidence']) mkdirSync(join(run, part), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/claude'), '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o700 });
const fetchBefore = globalThis.fetch;
globalThis.fetch = (async () => { throw new Error('No network in terminal proof'); }) as typeof fetch;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, neo: ReturnType<typeof createNeoService> | undefined;
let failedReads = 0;
let readFails = false;
let ledger: CodingPrLedgerRepository, pack: ReturnType<typeof createCodingPack>;
const evidence: Record<string, unknown> = { verified: false, providerTurns: 0, recipientConsumptionVerified: false };
const sql = () => app!.db.getDatabase();
const pending = () => sql().prepare('SELECT number, state, terminal_event_json, told_at FROM pack_coding_pr_ledger ORDER BY number').all() as { number: number; state: string; terminal_event_json: string | null; told_at: number | null }[];
const inputs = () => prOwnerInputs(sql());
let closedAt = 0;
const nodes = () => [8548, 8549].map(number => ({ number, title: `Synthetic ${number}`, headRefName: `synthetic-${number}`, headRefOid: `head-${number}`, isDraft: false, mergeable: 'MERGEABLE', reviewDecision: null, state: number === 8548 ? 'MERGED' : 'CLOSED', closedAt: new Date(closedAt).toISOString() }));
const raw = () => ({ data: { rateLimit: { remaining: 4000 }, repository: { nameWithOwner: repo, open: { pageInfo: { hasNextPage: false }, nodes: [] }, done: { nodes: nodes() } } } });
async function open() {
  app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  await app.jobProcessor.stop(); assert.notEqual(app.server.port, 8399);
  app.db.updateGlobalSettings({ neo: { packs: [] } });
  neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  ledger = new CodingPrLedgerRepository(sql());
  pack = createCodingPack({ database: sql, readPrs: async () => [], todoPrs: new CodingTodoPrRepository(sql()), prLedger: ledger, prEvents: new CodingPrEventRepository(sql()),
    prSweep: new CodingPrSweepRepository(sql()), projectRepos: () => [repo],
    readLedgerRepo: async () => {
      if (!readFails) return raw();
      failedReads++;
      return { error: 'synthetic GitHub reader unavailable' };
    },
    prSweepDeps: { tell: (ref, key, text) => neo!.sendToRef(ref, key, text), wake: (key, text) => neo!.wakeNeo(key, text) }, attend: async (event) => 'told' in (await neo!.attend(event)) });
}
async function close() { await neo?.dispose(); neo = undefined; await app?.cleanup(); app = undefined; }
try {
  await open();
  const watch = sql().prepare("UPDATE neo_pack_preferences SET value_json = ? WHERE pack = 'coding' AND scope_kind = 'global' AND scope_key = '' AND key = 'watchedRepos'");
  assert.equal(watch.run(JSON.stringify([repo])).changes, 1);
  closedAt = Date.now() + 1;
  for (const id of ['synthetic-terminal-neo', worker]) await app!.db.createSession({ id, title: id, workspacePath: join(run, 'home'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  neo!.repo.reserveBinding({ sessionId: 'synthetic-terminal-neo', projectId: null, kind: 'neo' });
  const activation = sql().prepare('SELECT activated_at FROM pack_coding_pr_event_state').get() as { activated_at: number };
  const observation = [
    { repo, number: 1, title: 'Historical', branch: 'historical', head: 'old', state: 'merged' as const, closedAt: activation.activated_at - 1 },
    ...nodes().map(node => ({ repo, number: node.number, title: node.title, branch: node.headRefName, head: node.headRefOid, state: (node.state === 'MERGED' ? 'merged' : 'closed') as 'merged' | 'closed', closedAt })),
  ];
  await ledger!.write('replace', repo, observation, closedAt + 1);
  assert.equal(pending().filter(row => row.terminal_event_json).length, 2);
  assert.equal(inputs().length, 0); evidence.afterLostReturn = pending();
  await close(); await open();
  assert.equal((sql().prepare('SELECT activated_at FROM pack_coding_pr_event_state').get() as { activated_at: number }).activated_at, activation.activated_at);
  const owners = sql().prepare('UPDATE pack_coding_pr_ledger SET owner = ? WHERE repo = ?');
  assert.equal(owners.run(JSON.stringify({ adapter: 'hyperneo', id: worker }), repo).changes, 3);
  sql().exec("CREATE TRIGGER reject_terminal_input BEFORE INSERT ON job_queue WHEN NEW.queue='worker_input' BEGIN SELECT RAISE(ABORT,'synthetic recipient rejection'); END");
  await pack!.sweep!(closedAt + 3);
  assert.equal(inputs().length, 0);
  assert.equal(sql().prepare('SELECT count(*) AS count FROM work_delivery_inputs').get().count, 0);
  assert.equal(pending().filter(row => row.terminal_event_json).length, 2);
  evidence.rejected = pending();
  await close(); await open();
  sql().exec('DROP TRIGGER reject_terminal_input');
  readFails = true;
  await Promise.all([pack!.sweep!(closedAt + 4), pack!.sweep!(closedAt + 5)]);
  assert.equal(failedReads, 2);
  assert.equal(ledger!.pollContext(repo).health?.reason, 'failed');
  evidence.failedReads = failedReads;
  readFails = false;
  const accepted = inputs();
  assert.deepEqual(accepted.map(input => input.key), [
    `neo-pr-event:${repo}#8548:head-8548:merged`,
    `neo-pr-event:${repo}#8549:head-8549:closed`,
  ]);
  assert(accepted.every(input => input.recipient === worker));
  assert(pending().every(row => row.terminal_event_json === null));
  assert(pending().filter(row => row.number !== 1).every(row => row.told_at !== null));
  assert.equal(pending().find(row => row.number === 1)?.told_at, null);
  evidence.accepted = { ledger: pending(), ownerInputs: accepted };
  sql().prepare("UPDATE job_queue SET run_at=? WHERE queue='worker_input'").run(Date.now() + 86400000);
  await close(); await open();
  await pack!.sweep!(closedAt + 6);
  assert.deepEqual(inputs(), accepted); assert.equal(sql().prepare('SELECT count(*) AS count FROM sdk_messages').get().count, 0);
  evidence.afterRestart = { ledger: pending(), ownerInputs: inputs() }; evidence.verified = true;
  console.log(JSON.stringify({ verified: true, ownerInputs: inputs().length, repeatDuplicates: 0, providerTurns: 0 }));
} finally {
  await close(); globalThis.fetch = fetchBefore; evidence.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/merged-pr-delivery.json'), JSON.stringify(evidence, null, 2));
}
