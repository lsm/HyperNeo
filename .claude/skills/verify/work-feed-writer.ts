import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { JobQueueProcessor } from '../../../packages/daemon/src/storage/job-queue-processor.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
const home = join(run, 'home');
const dbPath = join(run, 'data/daemon.db');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, dirname(dbPath));
assert(!existsSync(dirname(dbPath)));
for (const dir of ['workspace', 'evidence']) mkdirSync(join(run, dir), { recursive: true });

const claude = join(home, '.claude/projects/project/session.jsonl');
const codexId = '11111111-1111-4111-8111-111111111111';
const codex = join(home, `.codex/sessions/2026/rollout-${codexId}.jsonl`);
const cwd = '/synthetic/project';
const timestamp = new Date().toISOString();
const claudeTurn = (uuid: string, content: string) =>
  JSON.stringify({ type: 'user', uuid, cwd, timestamp, message: { content } }) + '\n';
const codexTurn = (id: string) =>
  JSON.stringify({
    type: 'response_item',
    timestamp,
    payload: {
      type: 'message',
      id,
      role: 'user',
      content: [{ type: 'input_text', text: 'osprey fixture' }],
    },
  }) + '\n';
for (const path of [claude, codex]) mkdirSync(dirname(path), { recursive: true });
const initial = claudeTurn('first', 'oriole fixture');
const additional = claudeTurn('second', 'kestrel fixture') + claudeTurn('third', 'kestrel fixture');
const rollout =
  JSON.stringify({ type: 'session_meta', payload: { id: codexId, cwd } }) +
  '\n' +
  Array.from({ length: 65 }, (_, index) => codexTurn(`turn-${index}`)).join('');
writeFileSync(claude, initial);
writeFileSync(codex, rollout);

const processors: JobQueueProcessor[] = [];
const start = JobQueueProcessor.prototype.start;
const mainSql: string[] = [];
const evidence: Record<string, unknown> = { mainSql };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
let reader: Database | undefined;

try {
  JobQueueProcessor.prototype.start = function () {
    processors.push(this);
  };
  try {
    app = await createDaemonApp({
      config: {
        ...getConfig({ host: '127.0.0.1', port: 0, dbPath, workspaceRoot: join(run, 'workspace') }),
        disableWorktrees: true,
        disableGoalProcessing: true,
      },
      verbose: false,
    });
  } finally {
    JobQueueProcessor.prototype.start = start;
  }
  const repo = app.jobQueue;
  const db = app.db.getDatabase();
  const view = (reader = new Database(dbPath, { readonly: true }));
  db.prepare("DELETE FROM job_queue WHERE status = 'pending'").run();
  db.exec(`WITH RECURSIVE seed(n) AS (
    VALUES (1) UNION ALL SELECT n + 1 FROM seed WHERE n < 12000
  ) INSERT INTO work_feed_offsets SELECT '/other-root/' || n, 1, 1, n FROM seed`);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    createSocket: createLocalSocket,
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.initialize();

  const prepare = db.prepare;
  db.prepare = (...args) => {
    if (/\bwork_feed_offsets\b|^\s*(?:INSERT\s+OR\s+IGNORE\s+INTO|DELETE\s+FROM)\s+message_search_content\b/i.test(args[0]))
      mainSql.push(args[0].trim().replace(/\s+/g, ' '));
    return Reflect.apply(prepare, db, args);
  };
  const feed = async (kind: 'claude' | 'codex', fail = false) => {
    const job = repo.enqueue({ queue: `work.feed.${kind}`, payload: {}, maxRetries: 0 });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const current = repo.getJob(job.id);
      if (current?.status === 'completed' || current?.status === 'dead' || current?.status === 'failed') {
        if (fail) assert.match(current.error ?? '', /synthetic checkpoint failure/);
        else assert.equal(current.status, 'completed', current.error ?? kind);
        return current.result;
      }
      if (current?.status === 'pending')
        await Promise.all(processors.map((processor) => processor.tick()));
      await new Promise((resume) => setTimeout(resume, 20));
    }
    assert.fail(`${kind} feed did not finish`);
  };
  const checkpoint = (path: string) =>
    view
      .prepare('SELECT offset, size FROM work_feed_offsets WHERE path = ?')
      .get(path);
  const matches = (term: string) =>
    (view.prepare('SELECT COUNT(*) AS n FROM message_search_fts WHERE message_search_fts MATCH ?')
      .get(term) as { n: number }).n;
  const indexed = (kind: string) =>
    (view.prepare('SELECT COUNT(*) AS n FROM message_search_content WHERE kind = ?')
      .get(kind) as { n: number }).n;
  const snapshot = () => ({
    claude: checkpoint(claude),
    codex: checkpoint(codex),
    oriole: matches('oriole'),
    kestrel: matches('kestrel'),
    osprey: matches('osprey'),
    claudeRows: indexed('claude'),
    codexRows: indexed('codex'),
  });
  const complete = (content: string) => ({ offset: Buffer.byteLength(content), size: Buffer.byteLength(content) });
  try {
    await hub.request('system.health', {});
    await Promise.all([feed('claude'), feed('codex')]);
    evidence.initial = snapshot();
    assert.deepEqual(evidence.initial, {
      claude: complete(initial),
      codex: complete(rollout),
      oriole: 1,
      kestrel: 0,
      osprey: 65,
      claudeRows: 1,
      codexRows: 65,
    });
    assert.deepEqual(await feed('claude'), { files: 0, turns: 0 });
    appendFileSync(claude, additional);
    db.exec(`CREATE TRIGGER fail_checkpoint BEFORE INSERT ON work_feed_offsets
      WHEN new.offset = ${Buffer.byteLength(initial + additional)}
      BEGIN SELECT RAISE(ABORT, 'synthetic checkpoint failure'); END`);
    await feed('claude', true);
    evidence.failedChunk = snapshot();
    assert.deepEqual(evidence.failedChunk, evidence.initial);
    db.exec('DROP TRIGGER fail_checkpoint');
    await feed('claude');
    db.exec("INSERT INTO work_started_sessions (adapter, id, started_at, kind) VALUES ('claude-code', 'session', 1, 'worker')");
    await hub.request('settings.global.update', { updates: { workFeedScope: 'own' } });
    await Promise.all([feed('claude'), feed('codex')]);
    evidence.ownScope = snapshot();
    assert.deepEqual(evidence.ownScope, {
      claude: complete(initial + additional),
      codex: null,
      oriole: 1,
      kestrel: 2,
      osprey: 0,
      claudeRows: 3,
      codexRows: 0,
    });
    await hub.request('settings.global.update', { updates: { workFeedScope: 'all' } });
    await feed('codex');
    evidence.allScope = snapshot();
    assert.equal(matches('osprey'), 65);
    assert.deepEqual(checkpoint(codex), complete(rollout));
    unlinkSync(codex);
    await feed('codex');
    evidence.final = snapshot();
    assert.deepEqual(evidence.final, {
      claude: complete(initial + additional),
      codex: null,
      oriole: 1,
      kestrel: 2,
      osprey: 0,
      claudeRows: 3,
      codexRows: 0,
    });
    const sibling = join(dirname(claude), 'sibling.jsonl');
    writeFileSync(sibling, initial);
    await feed('claude');
    assert.equal(indexed('claude'), 3);
    unlinkSync(claude);
    await feed('claude');
    evidence.sibling = {
      deleted: checkpoint(claude),
      retained: checkpoint(sibling),
      oriole: matches('oriole'),
      kestrel: matches('kestrel'),
      claudeRows: indexed('claude'),
    };
    assert.deepEqual(evidence.sibling, {
      deleted: null,
      retained: complete(initial),
      oriole: 1,
      kestrel: 0,
      claudeRows: 1,
    });
    const { status } = await hub.request<{ status: string }>('system.health', {});
    assert.equal(status, 'ok');
    evidence.healthRpcCalls = 2;
    assert.equal(mainSql.length, 0, 'work-feed offset and index SQL ran on the daemon main connection');
  } finally {
    db.prepare = prepare;
  }
} finally {
  reader?.close();
  await transport?.close();
  await Promise.all(processors.map((processor) => processor.stop()));
  await app?.cleanup();
  writeFileSync(join(run, 'evidence/work-feed-writer.json'), JSON.stringify(evidence, null, 2));
}
console.log('Both feeds indexed, unchanged files skipped, failed checkpoint rolled back, retry indexed, scope round trip, 65 pruned, sibling reindexed, 0 main feed statements');
