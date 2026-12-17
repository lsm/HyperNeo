import { publishCodingHumanMerge } from '../../../packages/daemon/src/lib/neo/packs/coding/human-merge-notice.ts';
import { createCodingDaemonMergeSweep } from '../../../packages/daemon/src/lib/neo/packs/coding/daemon-merge-sweep.ts';
import { CodingPrEventRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-events.ts';
import { readCodingPostableReviews } from '../../../packages/daemon/src/lib/neo/packs/coding/review-comment.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

const run = resolve(process.argv[2]), execFile = promisify(execFileCallback);
assert.equal(process.env.TMPDIR, join(run, 'tmp'));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['home', 'workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
const open = async () => {
  app = await createDaemonApp({ config: { ...config, disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
  await app.spaceRuntimeService.ready(); await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
};
const close = async () => { await service?.dispose(); service = undefined; await app?.cleanup(); app = undefined; };
const call = async (name: string, input: unknown) => {
  const { stdout } = await execFile(process.execPath, ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], { env: { ...process.env, VERIFY_PORT: String(app!.server.port) } });
  const reply = JSON.parse(stdout).reply;
  assert(!reply.error, JSON.stringify(reply)); return reply;
};
const save = async (value: string[]) => assert.deepEqual(await call('pack.preferences.set', { pack: 'coding', scope: { kind: 'global', key: '' }, key: 'watchedRepos', value }), { ok: true });
try {
  await open();
  await save(['chosen/repo']);
  const db = app!.db.getDatabase();
  db.exec(`INSERT INTO pack_coding_repo_aliases(alias,canonical) VALUES ('chosen/repo','current/repo');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=20000)
    INSERT INTO pack_coding_pr_ledger(repo,number,title,branch,head,state,state_since,read_at)
    SELECT CASE WHEN i=1 THEN 'current/repo' ELSE 'other/repo' END,i,'PR','work','head','unreviewed',1,1 FROM n`);
  const ledger = new CodingPrLedgerRepository(db);
  const start = performance.now();
  const visible = await ledger.read('list');
  const ms = performance.now() - start;
  assert.deepEqual(visible.map(row => row.repo), ['current/repo']);
  const watches = ledger.watches.bind(ledger);
  let checks = 0;
  ledger.watches = repo => { checks++; return watches(repo); };
  assert.deepEqual(ledger.list(), visible);
  await save([]);
  assert.deepEqual(await ledger.read('list'), []);
  console.log({ rows: 20001, visible: visible.length, afterRemoval: 0, checks, ms });
  assert(checks <= 2, 'Repeated watch decisions for the same repository');
  await save(['chosen/repo', 'other/repo']);
  db.exec(`UPDATE pack_coding_pr_ledger SET state = CASE WHEN number % 2 = 0 THEN 'merged' ELSE 'closed' END WHERE number > 2`);
  const url = 'https://github.com/current/repo/pull/1';
  ledger.stageFacts.observeHead(url, 'head', 1);
  ledger.recordStage({
    url, head: 'head', stage: 'review', verdict: 'pass',
    actor: { kind: 'agent', id: 'reviewer', harness: 'codex-desktop', model: 'synthetic' },
    ref: { adapter: 'codex-desktop', id: 'reviewer' },
    acceptanceContract: 'artifact:contract', evidence: ['artifact:proof'],
  });
  db.exec('UPDATE pack_coding_pr_ledger SET read_at = 2 WHERE number = 2');
  const gateway = app!.db.gateway, callWorker = gateway.call.bind(gateway);
  let handedOff: number[] = [];
  let largestBatch = 0, handoffReads = 0;
  gateway.call = (async (...args) => {
    if (args[0].name === 'coding.ledger.read' && args[1] === 'humanHandoffs') handoffReads++;
    const result = await callWorker(...args);
    if (args[1] === 'humanHandoffs' && Array.isArray(result)) handedOff = result.map(row => row.number);
    if (Array.isArray(result)) largestBatch = Math.max(largestBatch, result.length);
    return result;
  }) as typeof gateway.call;
  const started = performance.now();
  const reviews = await readCodingPostableReviews(db, 1);
  console.log({ largestBatch, reviews: reviews.length, reviewMs: performance.now() - started });
  assert.deepEqual(reviews.map(review => review.url), [url]);
  assert.equal(largestBatch, 1);
  db.exec('UPDATE pack_coding_pr_ledger SET closed_at = 3 WHERE number > 2');
  largestBatch = 0;
  const unexpected = async () => { throw new Error('Unexpected delivery for an unreviewed PR'); };
  const sweep = createCodingDaemonMergeSweep(
    () => db, ledger, new CodingPrEventRepository(db),
    { tell: unexpected, attend: unexpected }, () => { throw new Error('Unexpected GitHub request'); }
  );
  const mergeStart = performance.now();
  await sweep(3);
  console.log({ largestBatch, handoffReads, sweepMs: performance.now() - mergeStart });
  assert.equal(largestBatch, 2);
  assert.equal(handoffReads, 0);
  assert.equal(ledger.list().length, 20001);
  db.exec("INSERT OR IGNORE INTO neo_conversation (singleton,id,created_at) VALUES (1,'00000000-0000-4000-8000-000000008420',1)");
  for (const target of [url, 'https://github.com/other/repo/pull/3']) {
    assert(await publishCodingHumanMerge({ gateway, notify: () => {} }, `coding-no-checks:${target}:head`, 'Review this pull request'));
  }
  db.exec("UPDATE pack_coding_pr_ledger SET state='waiting_human' WHERE number=1");
  const handoffStart = performance.now();
  await sweep(4);
  console.log({ handedOff, handoffMs: performance.now() - handoffStart });
  assert.deepEqual(handedOff, [1]);
  const candidates = ledger.openRows();
  db.exec("UPDATE pack_coding_pr_ledger SET head='replacement' WHERE number=1");
  assert.deepEqual(await ledger.humanHandoffsCurrent(candidates), []);
  db.exec("UPDATE pack_coding_pr_ledger SET head='head' WHERE number=1");
  await save(['other/repo']);
  assert.deepEqual(await ledger.humanHandoffsCurrent(candidates), []);
} finally {
  await close();
}
