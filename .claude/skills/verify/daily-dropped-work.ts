process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { sweepNeoPacks } from '../../../packages/daemon/src/lib/neo/pack-sweep.ts';

const execFile = promisify(execFileCallback), run = resolve(process.argv[2]?.startsWith('/') ? process.argv[2] : process.argv.at(-1)!);
assert(run.startsWith('/private/tmp/') || process.env.TMPDIR === join(run, 'tmp'));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['home', 'workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
const hour = 3_600_000, at = Date.UTC(2026, 9, 24, 12), realNow = Date.now;
const root = 'neo:00000000-0000-4000-8000-000000008420';
let clock = at;
Date.now = () => clock;
const evidence: Record<string, unknown> = { head: existsSync('.git') ? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : null, receipts: [] };
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, service: ReturnType<typeof createNeoService> | undefined;
const open = async () => {
  app = await createDaemonApp({ config: { ...config, disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  if (process.argv.includes('off-main')) {
    const raw = app.db.getDatabase(), prepare = raw.prepare.bind(raw);
    raw.prepare = ((sql: string) => {
      if (sql.includes('state_since AS stateSince, read_at AS readAt')) throw new Error('Ledger inventory SQL forbidden on main');
      return prepare(sql);
    }) as typeof raw.prepare;
  }
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  service.pack('coding')!.sweep = async () => {};
};
const close = async () => { await service?.dispose(); service = undefined; await app?.cleanup(); app = undefined; };
const read = async (name: string, expected: number) => {
  const { stdout } = await execFile(process.execPath, ['.claude/skills/verify/rpc.ts', 'neo.conversation.read', JSON.stringify({ conversationId: root.slice(4), limit: 100 })], { env: { ...process.env, VERIFY_PORT: String(app!.server.port) } });
  const receipt = JSON.parse(stdout);
  (evidence.receipts as unknown[]).push({ name, receipt });
  const reply = receipt.reply;
  assert.equal(reply?.ok, true, JSON.stringify(receipt));
  const messages = reply.items.filter((entry: { role: string }) => entry.role === 'neo');
  assert.equal(messages.length, expected, name);
  return messages;
};
try {
  await open();
  app!.db.getDatabase().prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)').run(root, 'Synthetic coordinator', 'general', join(run, 'workspace'), new Date(at).toISOString(), new Date(at).toISOString(), 'active', '{}', '{}');
  service!.repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  service!.todos.openMatter({ id: 'recent', sessionId: root, projectId: null, originMessageId: null, title: 'Recent', request: 'Synthetic task', createdAt: at - hour });
  for (const id of ['stalled', 'waiting', 'idle']) {
    service!.todos.openMatter({ id, sessionId: root, projectId: null, originMessageId: null, title: id, request: 'Synthetic task', createdAt: at - 3 * hour });
    if (id !== 'stalled') {
      const item = service!.todos.addTodo(id, id, { title: id, doneWhen: 'Done', check: null, instruction: null, named: null }, at - 3 * hour);
      if (id === 'idle') {
        service!.todos.updateTodo(item, { state: 'doing' }, at - 3 * hour);
        service!.todoSessions.create(id, { verb: 'adopt', ref: { adapter: 'hyperneo', id: 'synthetic-worker' } });
        service!.todoSessions.recordLive(id, 'stopped', null);
        service!.todoSessions.recordCardCheck(id, { checkedAt: at, unchecked: false });
      }
    }
  }
  app!.db.getDatabase().prepare("UPDATE neo_pack_preferences SET value_json = ? WHERE pack = 'coding' AND key = 'watchedRepos'").run('["synthetic/plan"]');
  const db = app!.db.getDatabase();
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=20000)
    INSERT INTO pack_coding_pr_ledger(repo, number, title, branch, head, state, state_since, read_at, closed_at)
    SELECT CASE WHEN i=2 THEN 'synthetic/other' ELSE 'synthetic/plan' END, i, 'Item', 'branch', 'head',
      CASE WHEN i<=4 THEN 'approved_green' ELSE 'waiting_ci' END, ? - (i!=3), 1, CASE WHEN i=4 THEN 1 END FROM n`).run(at-hour);
  const gateway = app!.db.gateway, call = gateway.call.bind(gateway);
  let inventoryReads = 0;
  gateway.call = (async (op, method, ...args) => {
    if (op.name === 'coding.ledger.read' && method === 'list') inventoryReads++;
    return call(op, method, ...args);
  }) as typeof gateway.call;
  const start = performance.now();
  const stats = await service!.pack('coding')!.stats!(at);
  console.log(JSON.stringify({ statsMs: performance.now() - start, inventoryReads, stats }));
  assert.equal(stats['ready to merge >1h'], 1);
  assert.equal(inventoryReads, 0);
  await Promise.all([sweepNeoPacks(app!.jobQueue, service!), sweepNeoPacks(app!.jobQueue, service!)]);
  const first = (await read('daily message reaches conversation RPC', 1))[0].publication;
  for (const text of ['stalled asks: 1', 'todos waiting >2h: 1', 'idle workers without a report: 1', 'coding', 'ready to merge >1h: 1']) assert(first.fullText.includes(text), text);
  await close();
  await open();
  await sweepNeoPacks(app!.jobQueue, service!);
  await read('restart does not repeat today', 1);
  service!.todos.settleMatter(service!.todos.getMatter('stalled')!, 'done', 'Settled', clock);
  clock += 24 * hour;
  await sweepNeoPacks(app!.jobQueue, service!);
  const messages = await read('next day keeps history and new counts', 2);
  assert.equal(messages[0].publication.fullText, first.fullText);
  const nextDayStalled = await service!.todos.read('listStalledMatters', clock - 2 * hour);
  assert.deepEqual(nextDayStalled.map(ask => ask.id), ['recent']);
  evidence.nextDayStalled = nextDayStalled;
  assert(messages[1].publication.fullText.includes('stalled asks: 1'));
  clock += 24 * hour;
  let hookAttempts = 0;
  service!.filePacks = [
    { id: 'broken', describe: 'Synthetic failure', instructions: () => null, stats: () => { hookAttempts++; throw new Error('Synthetic stats failure'); } },
    { id: 'healthy', describe: 'Synthetic count', instructions: () => null, stats: () => ({ waiting: 4 }) },
    { id: 'large', describe: 'Synthetic large count', instructions: () => null, stats: () => ({ ['x'.repeat(17000)]: 1 }) },
  ];
  app!.db.updateGlobalSettings({ neo: { packs: ['broken', 'healthy', 'large'] } });
  await sweepNeoPacks(app!.jobQueue, service!);
  const bounded = (await read('faulty and oversized packs preserve the core report', 3)).at(-1).publication;
  assert(bounded.fullText.includes('Core: stalled asks: 1'));
  assert(bounded.fullText.includes('broken: unavailable'));
  assert(bounded.fullText.includes('healthy: waiting: 4'));
  assert(bounded.fullText.length <= 16000 && bounded.shortText.length <= 4000);
  await sweepNeoPacks(app!.jobQueue, service!);
  await read('a faulty hook does not repeat all day', 3);
  assert.equal(hookAttempts, 1);
  evidence.hookAttempts = hookAttempts;
  evidence.passed = true;
} catch (error) { evidence.error = String(error); throw error; }
finally { await close(); Date.now = realNow; evidence.resourcesClosed = true; writeFileSync(join(run, 'evidence/result.json'), JSON.stringify(evidence, null, 2)); }
