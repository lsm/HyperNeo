import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NEO_REORGANIZE_IDLE_MS, NEO_TOPICS_REORGANIZE_NIGHTLY } from '../../../packages/daemon/src/lib/neo/reorganize-nightly.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: unknown[] = [];
const neo = 'neo:10000000-0000-4000-8000-000000000007';
const network = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;
try {
  const app = await createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    verbose: false,
  });
  try {
    await app.jobProcessor.stop();
    const db = app.db.getDatabase();
    const registry = () => app.sessionManager.getOperationRegistry();
    const as = (sessionId: string) =>
      createOperationMcpHandler(registry, () => ({ sessionId, role: 'neo' }));
    const call = async (name: string, input: unknown, sessionId = neo) => {
      const reply = await as(sessionId)({ name, input });
      const result = JSON.parse(reply.content[0].text);
      evidence.push({ name, input, sessionId, isError: reply.isError ?? false, result });
      return result;
    };
    const stored = () =>
      (db.prepare('SELECT title, topic FROM neo_matters ORDER BY title').all() as {
        title: string;
        topic: string;
      }[]).map((row) => `${row.title}=${row.topic}`);

    db.prepare(
      "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', '/tmp', '2026-11-17T00:00:00Z', '2026-11-17T00:00:00Z', 'active', '{}', '{}')"
    ).run(neo);
    new NeoRepository(db).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
    const ids: Record<string, string> = {};
    for (const [title, topic] of [
      ['a-school', 'Kids'],
      ['b-camp', 'kids'],
      ['c-tutor', '孩子'],
      ['d-roof', '家'],
    ]) {
      const opened = await call('neo.matter.propose', { title, sourcePlan: null, goal: false, request: 'Synthetic request', topic });
      assert.equal(opened.ok, true);
      ids[title] = (await approveStandaloneProposal(new NeoAskTodoRepository(db), opened)).id;
    }
    await call('neo.matter.settle', { matterId: ids['b-camp'], status: 'done', outcome: 'Synthetic' });

    const recent = Date.now() - 60_000;
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
      INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,timestamp,input_kind)
      SELECT 'prompt-'||i, ?, 'user', '{}', CASE WHEN i=20000 THEN ? ELSE '2020-01-01T00:00:00.000Z' END, 'human' FROM n`)
      .run(neo, new Date(recent).toISOString());
    db.prepare("UPDATE job_queue SET run_at = 0 WHERE queue = ? AND status = 'pending'").run(NEO_TOPICS_REORGANIZE_NIGHTLY);
    const original = db.prepare;
    let mainIdleReads = 0;
    db.prepare = function (sql, options) {
      if (sql.includes("FROM neo_session_bindings WHERE kind = 'neo'") ||
          (sql.includes('SELECT timestamp FROM sdk_messages') && sql.includes("input_kind = 'human'"))) mainIdleReads++;
      return original.call(this, sql, options);
    };
    const idleStart = performance.now();
    await app.jobProcessor.tick();
    await app.jobProcessor.stop();
    db.prepare = original;
    console.log(JSON.stringify({ idleMs: performance.now() - idleStart, mainIdleReads }));
    assert.deepEqual(db.prepare("SELECT run_at FROM job_queue WHERE queue = ? AND status = 'pending'")
      .all(NEO_TOPICS_REORGANIZE_NIGHTLY), [{ run_at: recent + NEO_REORGANIZE_IDLE_MS }]);
    assert.equal(db.prepare("SELECT 1 FROM job_queue WHERE payload LIKE '%Daily topic tidy%'").all().length, 0);
    assert.equal(mainIdleReads, 0, 'Read nightly activity in the database worker');
    db.prepare("UPDATE sdk_messages SET timestamp = '2020-01-01T00:00:00.000Z' WHERE id = 'prompt-20000'").run();
    const moved = db
      .prepare("UPDATE job_queue SET run_at = 0 WHERE queue = ? AND status = 'pending'")
      .run(NEO_TOPICS_REORGANIZE_NIGHTLY).changes;
    assert.equal(moved, 1);
    db.exec(`INSERT INTO neo_concerns (id, title, summary, context, revision, created_at, updated_at)
      VALUES ('archive', 'Archive', '', '', 1, 1, 1), ('unused', 'Unused', '', '', 1, 1, 1)`);
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
      INSERT INTO neo_matters (id, session_id, title, request, status, outcome, created_at, updated_at, topic, project_id)
      SELECT 'old-'||i, ?, 'Old '||i, 'Synthetic request', 'done', 'Finished', i, i, 'Books', 'archive' FROM n`).run(neo);
    const folder = join(run, 'archive');
    mkdirSync(folder);
    const tools = join(run, 'identity-tools');
    mkdirSync(tools);
    const root = 'a'.repeat(40);
    writeFileSync(join(tools, 'git'), `#!/bin/sh
case "$*" in
  *--is-shallow-repository*) echo false ;;
  *--git-common-dir*) echo "$PWD/.git" ;;
  *rev-list*) echo ${root} ;;
esac
`, { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = tools + ':' + previousPath;
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
      INSERT INTO neo_project_workspaces (alias, project_id)
      SELECT 'folder:remote'||char(0)||'history-'||i, 'archive' FROM n`);
    db.prepare("INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, 'archive')")
      .run(`folder:${hostname()}\0${folder}`);
    db.prepare("INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, 'archive')")
      .run('repo:synthetic/archive\0legacy');
    let mainBackfillReads = 0;
    let mainFolderReads = 0, mainIdentityWrites = 0;
    const prepare = db.prepare;
    let mainTopicCounts = 0, mainCleanupReads = 0;
    db.prepare = function (sql, options) {
      if (sql.includes("FROM neo_project_workspaces WHERE alias LIKE 'repo:%'")) mainBackfillReads++;
      if (sql.includes('INSERT OR IGNORE INTO neo_project_workspaces')) mainIdentityWrites++;
      if (sql.includes("FROM neo_project_workspaces WHERE alias LIKE 'folder:%'")) mainFolderReads++;
      if (sql.includes('AS liveAsks') || sql.includes('SELECT project_id AS projectId, alias FROM neo_project_workspaces')) mainCleanupReads++;
      if (sql.includes('COUNT(*) AS count FROM neo_matters') && sql.includes('GROUP BY topic')) mainTopicCounts++;
      return prepare.call(this, sql, options);
    };
    const start = performance.now();
    await app.jobProcessor.tick();
    await app.jobProcessor.stop();
    process.env.PATH = previousPath;
    db.prepare = prepare;
    console.log(JSON.stringify({ nightlyMs: performance.now() - start, mainTopicCounts, mainCleanupReads, mainFolderReads, mainIdentityWrites, mainBackfillReads }));
    const nightly = db
      .prepare('SELECT status FROM job_queue WHERE queue = ? ORDER BY created_at')
      .all(NEO_TOPICS_REORGANIZE_NIGHTLY) as { status: string }[];
    const turns = db
      .prepare("SELECT queue, payload FROM job_queue WHERE payload LIKE '%Daily topic tidy%'")
      .all() as { queue: string; payload: string }[];
    evidence.push({ name: 'nightly job', nightly, turns });
    assert.deepEqual(
      nightly.map((job) => job.status),
      ['completed', 'completed', 'pending']
    );
    assert.equal(turns.length, 1);
    assert.equal(turns[0].queue, 'mailbox');
    assert.match(turns[0].payload, /Kids 2/);
    assert.match(turns[0].payload, /Books 20000/);
    assert.equal(mainTopicCounts, 0, 'Count all-time topics in the database worker');
    assert.deepEqual(db.prepare("SELECT id FROM neo_concerns WHERE id IN ('archive','unused')").all(), [{ id: 'archive' }]);
    assert.deepEqual(db.prepare("SELECT project_id FROM neo_project_workspaces WHERE alias = ?").get('git:' + root), { project_id: 'archive' });
    assert.deepEqual(db.prepare("SELECT project_id FROM neo_project_workspaces WHERE alias = ?").get('repository:github.com/synthetic/archive'), { project_id: 'archive' });
    assert.equal(mainBackfillReads, 0, 'Backfill repository identities in the database worker');
    assert.equal(mainIdentityWrites, 0, 'Record workspace identities in the database worker');
    assert.equal(mainFolderReads, 0, 'Read local identity folders in the worker');
    assert.equal(mainCleanupReads, 0, 'Read project cleanup facts off the main thread');
    let mainBindingReads = 0;
    db.prepare = function (sql, options) {
      if (sql.includes('FROM neo_session_bindings WHERE')) mainBindingReads++;
      return prepare.call(this, sql, options);
    };
    const previewStart = performance.now();
    try {
      const preview = await call('neo.projects.reorganize', { apply: false });
      assert.equal(preview.ok, true);
      assert.equal(preview.cleanupApplied, false);
      const denied = await call('neo.projects.reorganize', { apply: false }, 'unbound');
      assert.equal(denied.ok, false);
      assert.match(denied.reason, /^main_neo_only/);
    } finally {
      db.prepare = prepare;
    }
    console.log(JSON.stringify({ previewMs: performance.now() - previewStart, mainBindingReads }));
    assert.equal(mainBindingReads, 0, 'Read cleanup bindings in the database worker');
    db.prepare("UPDATE job_queue SET run_at = ? WHERE queue = 'mailbox'").run(Date.now() + 86400000);
    assert.equal(db.prepare("UPDATE job_queue SET run_at = 0, payload = json_set(payload, '$.lastRunAt', null) WHERE queue = ? AND status = 'pending'")
      .run(NEO_TOPICS_REORGANIZE_NIGHTLY).changes, 1);
    let mainWakeReads = 0;
    db.prepare = function (sql, options) {
      if (sql.includes("FROM neo_session_bindings WHERE kind = 'neo'")) mainWakeReads++;
      return prepare.call(this, sql, options);
    };
    const wakeStart = performance.now();
    try {
      await app.jobProcessor.tick();
      await app.jobProcessor.stop();
    } finally {
      db.prepare = prepare;
    }
    console.log(JSON.stringify({ wakeMs: performance.now() - wakeStart, mainWakeReads }));
    const recipients = db.prepare("SELECT json_extract(payload, '$.to.sessionId') AS id FROM job_queue WHERE queue = 'mailbox' AND payload LIKE '%Daily topic tidy%'").all();
    evidence.push({ name: 'repeat nightly wake', recipients, mainWakeReads });
    assert.deepEqual(recipients, [{ id: neo }, { id: neo }]);
    assert.equal(mainWakeReads, 0, 'Resolve the nightly wake recipient in the worker');
    db.exec("DELETE FROM neo_matters WHERE id LIKE 'old-%'");
    assert.match(turns[0].payload, /neo\.topic\.merge/);
    assert.equal(JSON.parse(turns[0].payload).to.sessionId, neo);

    const stranger = await call(
      'neo.topic.merge',
      { from: 'kids', to: '孩子' },
      'neo:10000000-0000-4000-8000-000000000008'
    );
    assert.equal(stranger.ok, false);
    assert.deepEqual(stored(), ['a-school=Kids', 'b-camp=kids', 'c-tutor=孩子', 'd-roof=家']);

    assert.deepEqual(await call('neo.topic.merge', { from: 'kids', to: '孩子' }), {
      ok: true,
      merged: 2,
    });
    const after = stored();
    evidence.push({ name: 'stored topics after merge', after });
    assert.deepEqual(after, ['a-school=孩子', 'b-camp=孩子', 'c-tutor=孩子', 'd-roof=家']);
    const rejected = await as(neo)({
      name: 'neo.topic.merge', input: { from: '孩子', to: '甲乙丙丁戊己A' },
    });
    assert.equal(rejected.isError, true);
    assert.deepEqual(stored(), after);
    evidence.push({ name: 'rejected merge', result: rejected.content[0].text });

    const legacy = '甲乙丙丁戊己A';
    db.prepare('UPDATE neo_matters SET topic = ? WHERE id = ?').run(legacy, ids['d-roof']);
    let from = legacy;
    for (const to of ['HyperNeo', 'neo-ios', '支付', 'Twelve cells', '甲乙丙丁戊👨‍👩‍👧‍👦', '家庭']) {
      assert.deepEqual(await call('neo.topic.merge', { from, to }), { ok: true, merged: 1 });
      assert(stored().includes(`d-roof=${to}`));
      from = to;
    }
  } finally {
    await app.cleanup();
  }
  console.log(
    `PASS: both nightly runs queued a turn for main Neo. The unbound session was refused and the topic merge updated two asks. Evidence: ${run}/evidence/topic-merge.json`
  );
} finally {
  globalThis.fetch = network;
  writeFileSync(join(run, 'evidence/topic-merge.json'), JSON.stringify(evidence, null, 2));
}
