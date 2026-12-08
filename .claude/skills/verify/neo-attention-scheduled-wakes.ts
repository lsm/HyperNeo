import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import { parseMailboxEntry } from "../../../packages/daemon/src/lib/mailbox/entry.ts";
import { createLocalSocket } from "../../../packages/daemon/src/lib/pairing/local-credential.ts";
import {
  JobQueueProcessor,
  type JobHandler,
} from "../../../packages/daemon/src/storage/job-queue-processor.ts";
import { NeoRepository } from "../../../packages/daemon/src/storage/repositories/neo-repository.ts";
import { MessageHub, WebSocketClientTransport } from "../../../packages/shared/src/mod.ts";

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.HOME, join(run, "home"));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, "data"));
for (const dir of ["workspace", "evidence"]) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, "bin/gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
globalThis.fetch = (() => {
  throw new Error("External HTTP is disabled");
}) as typeof fetch;

const register = JobQueueProcessor.prototype.register;
let fire: JobHandler | undefined;
JobQueueProcessor.prototype.register = function (queue, handler, options) {
  if (queue === "sessionSchedule.fire") fire = handler;
  return register.call(this, queue, handler, options);
};

const app = await createDaemonApp({
  config: {
    ...getConfig({
      port: 0,
      host: "127.0.0.1",
      dbPath: join(run, "data/daemon.db"),
      workspaceRoot: join(run, "workspace"),
    }),
    disableGoalProcessing: true,
    disableWorktrees: true,
  },
  verbose: false,
});
JobQueueProcessor.prototype.register = register;
const port = app.server.port;
const hub = new MessageHub({ defaultSessionId: "global" });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url),
});
hub.registerTransport(transport);
const evidence: Record<string, unknown> = { port, pass: false };
const clock = Date.now;
try {
  assert(port && port !== 8399);
  assert(fire, "The real daemon did not register the schedule handler");
  await app.jobProcessor.stop();
  await transport.initialize();
  const call = <T>(name: string, input: unknown) =>
    hub.request<T>("operation.invoke", { name, input });
  const conversationId = crypto.randomUUID();
  const root = `neo:${conversationId}`;
  const raw = app.db.getDatabase();
  await app.db.createSession({
    id: root,
    title: "Scheduled proof",
    workspacePath: join(run, "workspace"),
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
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
  new NeoRepository(raw).reserveBinding({ sessionId: root, kind: "neo", projectId: null });
  const { sessionId: plain } = await hub.request<{ sessionId: string }>("session.create", {
    workspacePath: join(run, "workspace"),
    config: { provider: "anthropic", model: "sonnet", thinkingLevel: "off", queryMode: "manual" },
  });
  for (const id of [root, plain]) {
    const session = await app.sessionManager.getSessionForControl(id);
    assert(session);
    await session.stateManager.setIdle();
  }
  const at = clock() + 600_000;
  const schedule = async (id: string, note: string) => {
    const result = await call<{ ok: boolean; schedule: { id: string; pendingJobId: string } }>(
      "schedule.session.create",
      { target: { adapter: "hyperneo", id }, cadence: { kind: "once", at }, note },
    );
    assert(result.ok, JSON.stringify(result));
    return result.schedule;
  };
  const neoWake = await schedule(root, "Review the scheduled checklist");
  const plainWake = await schedule(plain, "Check the other session");
  Date.now = () => at;
  for (const item of [neoWake, plainWake]) {
    const job = app.jobQueue.getJob(item.pendingJobId);
    assert(job);
    assert.deepEqual(await fire(job), { outcome: "fired" });
    const history = await call<{ runs: { messageId: string; outcome: string }[] }>(
      "schedule.session.runs",
      { scheduleId: item.id },
    );
    assert.equal(history.runs.length, 1);
    assert.equal(history.runs[0]?.outcome, "fired");
    assert.equal(history.runs[0]?.messageId, `schedule:${item.id}:${at}`);
    assert.deepEqual(await fire(job), { outcome: "superseded" });
  }
  const mailbox = (sessionId: string) =>
    app.jobQueue
      .listActiveByPayload("mailbox", { "to.sessionId": sessionId })
      .map(({ payload }) => parseMailboxEntry(payload));
  const neoMail = mailbox(root);
  evidence.neoMail = neoMail.map((item) => ({
    origin: item?.origin,
    content: item?.message.message.content,
  }));
  assert.equal(neoMail.length, 1);
  const [round] = neoMail;
  assert.equal(round?.origin, "neo.attention", "a due Neo wake should be one attention round");
  assert(round?.messageUuid);
  const body = String(round.message.message.content);
  assert.match(body, /## P1/);
  assert.match(body, /Review the scheduled checklist/);
  const otherMail = mailbox(plain);
  assert.equal(otherMail.length, 1);
  assert.match(otherMail[0]?.origin ?? "", /^scheduled_wake:/);
  assert.equal(otherMail[0]?.messageUuid, `schedule:${plainWake.id}:${at}`);
  Date.now = clock;
  app.jobProcessor.start();
  const deadline = performance.now() + 10_000;
  for (;;) {
    const { messages } = await hub.request<{ messages: { uuid: string; text: string }[] }>(
      "session.messages.byStatus",
      { sessionId: root, status: "deferred" },
    );
    if (messages.some(({ uuid, text }) => uuid === round.messageUuid && text === body)) break;
    assert(performance.now() < deadline, "The schedule round did not reach the session");
    await Bun.sleep(25);
  }
  const history = await call<{
    items: { role: string; wake?: { scheduleId: string; title: string; firedAt: number } }[];
  }>("neo.conversation.read", { conversationId });
  const wakes = history.items.flatMap(({ wake }) => (wake ? [wake] : []));
  evidence.wakes = wakes;
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]?.scheduleId, neoWake.id);
  assert.equal(wakes[0]?.title, "Review the scheduled checklist");
  assert.equal(wakes[0]?.firedAt, at);
  evidence.pass = true;
  console.log(
    "PASS Neo received one P1 round and both schedules retained their occurrence histories.",
  );
} finally {
  Date.now = clock;
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, "evidence/scheduled-wake-round.json"), JSON.stringify(evidence, null, 2));
}
