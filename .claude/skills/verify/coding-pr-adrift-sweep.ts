import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import { createLocalSocket } from "../../../packages/daemon/src/lib/pairing/local-credential.ts";
import { createNeoService } from "../../../packages/daemon/tests/unit/helpers/neo-service.ts";

const run = resolve(process.argv[2]);
const repo = "synthetic/adrift";
const worker = "synthetic-archived-owner";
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
writeFileSync(join(run, "bin/gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
globalThis.fetch = (() => {
  throw new Error("External HTTP is disabled");
}) as typeof fetch;

const MIN = 60_000;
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
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO pack_coding_pr_ledger
       (repo, number, title, branch, head, state, state_since, owner, read_at, author_is_bot)
     VALUES (?, ?, ?, 'b', ?, ?, ?, ?, ?, 0)`,
  );
  insert.run(
    repo,
    7,
    "Conflict nobody owns",
    "a".repeat(40),
    "dirty",
    now - 30 * MIN,
    null,
    now,
  );
  insert.run(
    repo,
    8,
    "Review wait, owner archived",
    "b".repeat(40),
    "waiting_review",
    now - 3 * 60 * MIN,
    JSON.stringify({ adapter: "hyperneo", id: worker }),
    now,
  );
  db.prepare(
    `INSERT INTO work_sessions (adapter, id, name, status, archived, updated_at)
     VALUES ('hyperneo', ?, 'w', 'idle', 1, 0)`,
  ).run(worker);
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
    ).map(({ text }) => text);
  const adrift = () => notes().filter((text) => text.includes("PR adrift:"));
  const sweep = async (when: number) => {
    db.prepare("UPDATE pack_coding_pr_ledger SET read_at = ?").run(when);
    await coding.sweep!(when);
  };

  await sweep(now);
  const first = adrift();
  assert.equal(first.length, 2, JSON.stringify(notes()));
  assert(
    first.some(
      (text) => text.includes("/pull/7") && text.includes("nobody is looking"),
    ),
  );
  assert(
    first.some(
      (text) => text.includes("/pull/8") && text.includes("nobody is looking"),
    ),
  );
  assert(!notes().some((text) => text.includes("without a known worker")));
  const since = db
    .prepare(
      "SELECT number, adrift_since AS at FROM pack_coding_pr_ledger ORDER BY number",
    )
    .all() as { number: number; at: number }[];
  assert.deepEqual(since, [
    { number: 7, at: now },
    { number: 8, at: now },
  ]);
  evidence.firstSweep = { reminders: first, adriftSince: since };

  await sweep(now + 10 * MIN);
  assert.equal(adrift().length, 2);
  const owner = db
    .prepare(
      "SELECT count(*) AS n FROM job_queue WHERE queue = 'mailbox' AND payload LIKE ?",
    )
    .get(`%${worker}%`) as { n: number };
  assert.equal(owner.n, 0);
  evidence.waitingAddsNothing = true;
  evidence.archivedOwnerNotMessaged = true;
  evidence.passed = true;
  console.log(
    "PASS: two adrift pull requests each gave Neo one coding.pr_adrift reminder",
  );
} finally {
  ws?.close();
  await neo?.dispose();
  await app?.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(
    join(run, "evidence/coding-pr-adrift-sweep.json"),
    JSON.stringify(evidence, null, 2),
  );
}
