import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import { createLocalSocket } from "../../../packages/daemon/src/lib/pairing/local-credential.ts";
import { createNeoService } from "../../../packages/daemon/tests/unit/helpers/neo-service.ts";

const run = resolve(process.argv[2]);
const repo = "synthetic/issues";
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.HOME, join(run, "home"));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, "data"));
assert(!existsSync(join(run, "data")));
for (const key of [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
])
  assert.equal(process.env[key], undefined);
mkdirSync(join(run, "evidence"), { recursive: true });
globalThis.fetch = (() => {
  throw new Error("External HTTP is disabled");
}) as typeof fetch;

const HOUR = 3_600_000;
const now = Date.now();
const agent =
  "Steps to fix.\n\nAgent: synthetic-model (effort: low) via Synthetic";
const node = (number: number, body: string, createdAt: number) => ({
  number,
  title: `Synthetic issue ${number}`,
  body,
  createdAt: new Date(createdAt).toISOString(),
  state: "OPEN",
  assignees: { totalCount: 0 },
  labels: { nodes: [] },
  closedByPullRequestsReferences: { nodes: [] },
  parent: null,
});
const page = {
  data: {
    search: {
      issueCount: 3,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        node(40, agent, now - 12 * HOUR),
        node(41, agent, now - 6 * HOUR),
        node(42, "Filed by hand.", now - 6 * HOUR),
      ],
    },
  },
};
writeFileSync(join(run, "evidence/issue-page.json"), JSON.stringify(page));
writeFileSync(
  join(run, "bin/gh"),
  `#!/bin/sh
case "$*" in *type:ISSUE*) ;; *) exit 1 ;; esac
echo "$*" >> "${join(run, "evidence/gh-issue-reads.log")}"
printf 'HTTP/2.0 200 OK\\r\\nx-ratelimit-resource: graphql\\r\\nx-ratelimit-remaining: 4999\\r\\n\\r\\n'
cat "${join(run, "evidence/issue-page.json")}"
`,
  { mode: 0o700 },
);

const evidence: Record<string, unknown> = { passed: false };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let neo: ReturnType<typeof createNeoService> | undefined;
let ws: WebSocket | undefined;
try {
  app = await createDaemonApp({
    config: getConfig({
      port: 0,
      host: "127.0.0.1",
      dbPath: join(run, "data/daemon.db"),
    }),
    verbose: false,
  });
  await app.jobProcessor.stop();
  assert(app.server.port && app.server.port !== 8399);
  neo = createNeoService(
    app.db,
    app.sessionManager,
    app.messageHub,
    app.internalEventBus,
  );
  const at = new Date().toISOString();
  await app.db.createSession({
    id: "synthetic-neo",
    title: "Synthetic Neo",
    workspacePath: join(run, "home"),
    createdAt: at,
    lastActiveAt: at,
    status: "active",
    config: { queryMode: "manual" },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  neo.repo.reserveBinding({
    sessionId: "synthetic-neo",
    projectId: null,
    kind: "neo",
  });
  ws = new createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    ws!.onopen = () => done();
    ws!.onerror = () => fail(new Error("connect"));
  });
  const watched = await new Promise<{ ok: boolean }>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error("RPC timeout")), 10_000);
    ws!.onmessage = (event) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timer);
      if (reply.error) fail(new Error(JSON.stringify(reply.error)));
      else done(reply.data);
    };
    ws!.send(
      JSON.stringify({
        id,
        type: "REQ",
        sessionId: "global",
        method: "operation.invoke",
        data: {
          name: "pack.preferences.set",
          input: {
            pack: "coding",
            scope: { kind: "global", key: "" },
            key: "watchedRepos",
            value: [repo],
          },
        },
        timestamp: at,
        version: "1.0.0",
      }),
    );
  });
  assert.equal(watched.ok, true);

  const db = app.db.getDatabase();
  db.prepare(
    `INSERT INTO pack_coding_issue_watch (repo, started_at, read_at, episodes_json)
     VALUES (?, ?, NULL, '{}')`,
  ).run(repo, now - 10 * HOUR);
  const coding = neo.builtinPacks.find((pack) => pack.id === "coding");
  assert(coding?.sweep);
  const notes = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
            WHERE queue = 'neo_notes' ORDER BY id`,
        )
        .all() as { text: string }[]
    )
      .map(({ text }) => text)
      .filter((text) => text.includes("Issue unclaimed:"));

  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO pack_coding_repo_aliases(alias, canonical)
    SELECT 'synthetic/alias-'||i, 'synthetic/project-'||i FROM n`);
  const canonical = "synthetic/renamed";
  db.prepare("INSERT INTO pack_coding_repo_aliases(alias, canonical) VALUES (?, ?)").run(repo, canonical);
  let directAliases = 0;
  const original = db.prepare;
  db.prepare = function(sql, options) {
    if (sql.includes("SELECT canonical FROM pack_coding_repo_aliases WHERE alias")) directAliases++;
    return original.call(this, sql, options);
  };
  const started = performance.now();
  try {
    await coding.sweep(now);
  } finally {
    db.prepare = original;
  }
  console.log(JSON.stringify({ sweepMs: performance.now() - started, directAliases }));
  const first = notes();
  assert.equal(first.length, 1, JSON.stringify(first));
  assert(first[0].includes(`github.com/${canonical}/issues/41`));
  assert(first[0].includes("reminder 1"));
  const watch = db
    .prepare(
      "SELECT read_at AS readAt, episodes_json AS episodes FROM pack_coding_issue_watch",
    )
    .get() as { readAt: number; episodes: string };
  assert.equal(watch.readAt, now);
  assert.deepEqual(JSON.parse(watch.episodes), { 41: now });
  evidence.firstSweep = { reminders: first, watch };

  await coding.sweep(now + HOUR);
  assert.equal(notes().length, 1);
  assert.equal(directAliases, 0);
  evidence.waitingAddsNothing = true;
  evidence.passed = true;
  console.log(
    "PASS: one coding.issue_unclaimed reminder for the one new agent-filed issue",
  );
} finally {
  ws?.close();
  await neo?.dispose();
  await app?.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(
    join(run, "evidence/coding-issue-reminders.json"),
    JSON.stringify(evidence, null, 2),
  );
}
