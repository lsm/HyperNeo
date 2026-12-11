import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import { neoFolder } from "../../../packages/daemon/src/lib/neo/folder.ts";
import type { OperationRegistry } from "../../../packages/daemon/src/lib/operations/registry.ts";
import { NeoRepository } from "../../../packages/daemon/src/storage/repositories/neo-repository.ts";
import { NeoAskTodoRepository } from "../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts";
import { NeoTodoSessionRepository } from "../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts";

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.HOME, join(run, "home"));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, "data"));
assert(!existsSync(join(run, "data/daemon.db")));
mkdirSync(join(run, "evidence"), { recursive: true });

const root = "neo:10000000-0000-4000-8000-000000013192";
const worker = "10000000-0000-4000-8000-000000013193";
const at = Date.now() - 60_000;
let scripted: unknown = null;
const reads: { status: unknown }[] = [];
const app = await createDaemonApp({
  config: getConfig({
    port: 0,
    host: "127.0.0.1",
    dbPath: join(run, "data/daemon.db"),
  }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const real = app.sessionManager.getOperationRegistry.bind(app.sessionManager);
app.sessionManager.getOperationRegistry = (): OperationRegistry => {
  const registry = real();
  const status = registry.get("work.status")!;
  return {
    entries: registry.entries,
    get: (name) =>
      name !== "work.status"
        ? registry.get(name)
        : {
            ...status,
            execute: async (input, caller) => {
              if ((input as { ref: { id: string } }).ref.id !== worker)
                return status.execute(input, caller);
              reads.push({ status: scripted });
              return scripted as never;
            },
          },
  };
};
const refresh = async () => {
  const job = app.jobQueue.enqueue({
    queue: "neo.work.driver.refresh",
    payload: { scope: "neo" },
    runAt: Date.now(),
  });
  const deadline = performance.now() + 25000;
  while (performance.now() < deadline) {
    const current = app.jobQueue.getJob(job.id)!;
    if (current.status === "completed") return;
    assert.notEqual(current.status, "dead", JSON.stringify(current));
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error("driver refresh did not complete");
};
const evidence: Record<string, unknown> = { reads };
try {
  const db = app.db.getDatabase();
  await app.db.createSession({
    id: root,
    title: "Synthetic Neo",
    workspacePath: neoFolder(),
    createdAt: new Date(at).toISOString(),
    lastActiveAt: new Date(at).toISOString(),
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
  new NeoRepository(db).reserveBinding({
    sessionId: root,
    kind: "neo",
    projectId: null,
  });
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  store.openMatter({
    id: "ask",
    title: "Worker status",
    request: "One stored status",
    sessionId: root,
    projectId: null,
    originMessageId: null,
    createdAt: at,
  });
  const todo = store.addTodo(
    "step",
    "ask",
    {
      approvedAt: at,
      dependsOn: [],
      title: "step",
      doneWhen: "Done",
      check: null,
      instruction: null,
      named: null,
    },
    at,
  );
  const ref = { adapter: "hyperneo", id: worker };
  sessions.create("step", { verb: "adopt", ref });
  sessions.recordRef("step", ref, at);
  store.updateTodo(todo, { state: "doing", startedAt: at }, at);

  let activity = 1;
  const round = async (value: unknown) => {
    scripted = value;
    db.prepare(
      `INSERT OR REPLACE INTO work_sessions (adapter, id, name, status, last_activity_at, updated_at)
      VALUES ('hyperneo', ?, 'W', 'running', ?, 0)`,
    ).run(worker, ++activity);
    const before = reads.length;
    await refresh();
    assert(reads.length > before, "the refresh read the worker");
    const card = sessions.readCard("step")!;
    const queued = sessions
      .queueFacts()
      .running.find((entry) => entry.title === "step");
    const step = sessions
      .neoStepFacts()
      .steps.find((row) => row.todo.id === "step");
    return {
      state: store.getTodo("step")!.state,
      stored: card.liveStatus,
      liveSince: card.liveSince,
      check: sessions.readCardCheck("step"),
      queueIdle: queued?.idle,
      ownerWorkerStatus: step?.facts.worker?.status,
    };
  };
  const ok = (value: Record<string, unknown>) => ({
    ok: true,
    value: {
      ref,
      title: "Synthetic worker",
      place: { machine: "proof", name: "proof", folder: run },
      ...value,
    },
  });
  const now = Date.now();

  const seen = (r: Awaited<ReturnType<typeof round>>) => [
    r.stored,
    r.check?.unchecked,
    r.queueIdle,
    r.ownerWorkerStatus,
  ];
  const idleAfterReply = await round(
    ok({ status: "done", lastActivityAt: now, lastReplyAt: now }),
  );
  assert.deepEqual(seen(idleAfterReply), ["done", false, true, "idle"]);
  const runsAgain = await round(
    ok({ status: "running", lastActivityAt: now + 1, lastReplyAt: now }),
  );
  assert.deepEqual(
    seen(runsAgain),
    ["running", false, false, "running"],
    "running again after a reply",
  );
  const idleAgain = await round(
    ok({ status: "done", lastActivityAt: now + 2, lastReplyAt: now + 2 }),
  );
  assert.deepEqual(seen(idleAgain), ["done", false, true, "idle"]);
  const failedRead = await round({
    ok: false,
    reason: "busy",
    detail: "synthetic",
  });
  assert.deepEqual(
    seen(failedRead),
    ["done", true, false, "unknown"],
    "a failed read is unknown",
  );
  Object.assign(evidence, { idleAfterReply, runsAgain, idleAgain, failedRead });
  const nudge = sessions.readNudge("step");
  evidence.nudgeLive = nudge?.live ?? null;
  evidence.verified = true;
  console.log(
    "VERIFIED: settle writes one stored status; queue and owner facts read it; running again after a reply shows running.",
  );
} finally {
  await app.cleanup();
  writeFileSync(
    join(run, "evidence/neo-worker-status-wire.json"),
    JSON.stringify(evidence, null, 2),
  );
}
