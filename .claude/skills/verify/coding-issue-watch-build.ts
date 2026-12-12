import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import {
  planCodingUnclaimedIssues,
  readCodingNewIssues,
} from '../../../packages/daemon/src/lib/neo/packs/coding/unclaimed-issues.ts';
import {
  codingIssueWatchReads,
  codingIssueWatchWrites,
} from '../../../packages/daemon/src/lib/neo/packs/coding/unclaimed-issues-db.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

const HOUR = 3_600_000;
const REPO = 'synthetic/widgets';
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
const evidence: Record<string, unknown> = { passed: false };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;

async function boot() {
  app = await createDaemonApp({ config, verbose: false });
  await app.jobProcessor.stop();
  assert(app.server.port && app.server.port !== 8399);
  return app;
}
const db = () => (app ?? assert.fail('daemon not running')).db.getDatabase();
const gateway = () => gatewayFor(db());
const node = (number: number, body: string, extra: Record<string, unknown> = {}) => ({
  number,
  title: `Synthetic issue ${number}`,
  body,
  createdAt: new Date(Date.now() - 6 * HOUR).toISOString(),
  state: 'OPEN',
  assignees: { totalCount: 0 },
  labels: { nodes: [] },
  closedByPullRequestsReferences: { nodes: [] },
  parent: null,
  ...extra,
});

try {
  await boot();
  const start = Date.now() - 10 * HOUR;
  assert.equal(await gateway().run(codingIssueWatchReads, { method: 'get', args: [REPO] }), null);
  await gateway().run(codingIssueWatchWrites, {
    method: 'save',
    args: [REPO, { startedAt: start, readAt: null, episodes: {} }],
  });
  db()
    .prepare(
      `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
       VALUES ('neo:synthetic', 'Neo', '2026-12-01', '2026-12-01', 'active', '{}', '{}')`
    )
    .run();
  db()
    .prepare(
      `INSERT INTO neo_matters (id, session_id, title, request, status, repo, created_at, updated_at)
       VALUES ('matter-1', 'neo:synthetic', 'Matter', 'Request', 'open', 'github.com/synthetic/widgets', 1, 1)`
    )
    .run();
  db()
    .prepare(
      `INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
       VALUES ('todo-1', 'matter-1', 0, 'Fix #2', 'Fixed', 'doing', 1, 1)`
    )
    .run();

  const agent = 'Broken.\n\nAgent: claude-opus-5-5 (effort: high) via Claude';
  const pages = [
    [node(1, agent), node(2, agent)],
    [
      node(3, 'Filed by hand.'),
      node(4, agent, { labels: { nodes: [{ name: 'later' }] } }),
      node(5, agent, { assignees: { totalCount: 1 } }),
    ],
  ];
  const calls: string[][] = [];
  const read = await readCodingNewIssues(REPO, start, async (args) => {
    calls.push(args);
    const nodes = pages[calls.length - 1];
    const more = calls.length < pages.length;
    return {
      ok: true,
      data: {
        data: {
          search: {
            issueCount: 5,
            pageInfo: { hasNextPage: more, endCursor: more ? 'next' : null },
            nodes,
          },
        },
      },
    };
  });
  assert(read.ok);
  assert.equal(calls.length, 2);
  assert.equal(read.issues.length, 5);
  evidence.pagesRead = calls.length;

  const todos = await gateway().run(codingIssueWatchReads, { method: 'openTodos', args: [] });
  const saved = await gateway().run(codingIssueWatchReads, { method: 'get', args: [REPO] });
  assert(saved);
  const now = Date.now();
  const first = planCodingUnclaimedIssues({
    repo: REPO,
    issues: read.issues,
    todos,
    startedAt: saved.startedAt,
    episodes: saved.episodes,
    now,
  });
  assert.deepEqual(
    first.listed.map(({ number }) => number),
    [1]
  );
  evidence.listed = first.listed;
  await gateway().run(codingIssueWatchWrites, {
    method: 'save',
    args: [REPO, { startedAt: saved.startedAt, readAt: now, episodes: first.episodes }],
  });

  await app!.cleanup();
  await boot();
  const after = await gateway().run(codingIssueWatchReads, { method: 'get', args: [REPO] });
  assert.deepEqual(after, { repo: REPO, startedAt: start, readAt: now, episodes: { 1: now } });
  const again = planCodingUnclaimedIssues({
    repo: REPO,
    issues: read.issues,
    todos: await gateway().run(codingIssueWatchReads, { method: 'openTodos', args: [] }),
    startedAt: after.startedAt,
    episodes: after.episodes,
    now: now + HOUR,
  });
  assert.deepEqual(again.listed, [{ number: 1, title: 'Synthetic issue 1', since: now }]);
  evidence.episodeSurvivesRestart = after;
  evidence.passed = true;
  console.log('PASS: only the unclaimed agent issue is listed; its episode survives a restart');
} finally {
  await app?.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(
    join(run, 'evidence/coding-issue-watch-build.json'),
    JSON.stringify(evidence, null, 2)
  );
}
