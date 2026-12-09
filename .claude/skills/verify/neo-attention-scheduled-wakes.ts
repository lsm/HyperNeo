import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import { parseMailboxEntry } from "../../../packages/daemon/src/lib/mailbox/entry.ts";
import { createScheduleDelivery } from "../../../packages/daemon/src/lib/scheduler/session-schedule-delivery.ts";
import { SessionScheduler } from "../../../packages/daemon/src/lib/scheduler/session-schedules.ts";
import { SessionScheduleRepository } from "../../../packages/daemon/src/storage/repositories/session-schedule-repository.ts";
import { createLocalSocket } from "../../../packages/daemon/src/lib/pairing/local-credential.ts";
import {
  JobQueueProcessor,
  type JobHandler,
} from "../../../packages/daemon/src/storage/job-queue-processor.ts";
import { NeoRepository } from "../../../packages/daemon/src/storage/repositories/neo-repository.ts";
import type { SDKMessage } from "@hyperneo/shared/sdk";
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
  const oldWake = await schedule(root, "Already queued before upgrade");
  Date.now = () => at;
  const oldOccurrence = new SessionScheduleRepository(raw).get(oldWake.id);
  assert(oldOccurrence);
  await createScheduleDelivery(app.db, () => app.sessionManager.getOperationRegistry()).deliver(
    oldOccurrence,
    `schedule:${oldOccurrence.id}:${at}`,
    "Already queued before upgrade",
  );

  const finishRun = SessionScheduler.prototype.finishRun;
  const neoJob = app.jobQueue.getJob(neoWake.pendingJobId);
  assert(neoJob);
  SessionScheduler.prototype.finishRun = function (schedule, ...args) {
    if (schedule.id === neoWake.id) throw new Error("Synthetic interruption after admission");
    return finishRun.call(this, schedule, ...args);
  };
  try {
    await assert.rejects(fire(neoJob), /Synthetic interruption after admission/);
  } finally {
    SessionScheduler.prototype.finishRun = finishRun;
  }

  for (const item of [neoWake, plainWake, oldWake]) {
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
  const [round] = neoMail.filter((entry) => entry?.origin === "neo.attention");
  assert.equal(neoMail.length, 2);
  assert.equal(
    neoMail.filter((entry) => entry?.messageUuid === `schedule:${oldWake.id}:${at}`).length,
    1,
  );
  assert.equal(round?.origin, "neo.attention", "a due Neo wake should be one attention round");
  assert(round?.messageUuid);
  const body = String(round.message.message.content);
  assert.match(body, /## P1/);
  assert.match(body, /Review the scheduled checklist/);
  const otherMail = mailbox(plain);
  assert.equal(otherMail.length, 1);
  assert.match(otherMail[0]?.origin ?? "", /^scheduled_wake:/);
  assert.equal(otherMail[0]?.messageUuid, `schedule:${plainWake.id}:${at}`);
  const startedAt = clock();
  Date.now = () => at + clock() - startedAt;
  app.jobProcessor.start();
  const sdk = app.db.getSDKMessageRepo();
  const deadline = performance.now() + 10_000;
  for (;;) {
    const status = sdk.getUserSendStatus(root, round.messageUuid);
    evidence.inputStatus = status;
    evidence.mailboxStatus = app.jobQueue.getLatestByPayload("mailbox", {
      messageUuid: round.messageUuid,
    })?.status;
    if (status === "deferred" || status === "enqueued") {
      const { messages } = await hub.request<{ messages: { uuid: string; text: string }[] }>(
        "session.messages.byStatus",
        { sessionId: root, status },
      );
      assert(messages.some(({ uuid, text }) => uuid === round.messageUuid && text === body));
      break;
    }
    assert(performance.now() < deadline, "The schedule round did not reach the session");
    await Bun.sleep(25);
  }
  await app.jobProcessor.stop();
  assert.equal(sdk.markDeliveryConsumedByUuids(root, [round.messageUuid]).length, 1);
  assert(
    sdk.saveSDKMessage(root, {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Checklist reviewed.",
      uuid: crypto.randomUUID(),
      session_id: root,
      timestamp: new Date(Date.now()).toISOString(),
      neoInputOrigin: { sessionId: root, messageId: round.messageUuid },
    } as SDKMessage),
  );
  const history = await call<{
    ok: boolean;
    items: {
      role: string;
      wake?: { scheduleId: string; title: string; firedAt: number; summary: string };
    }[];
  }>("neo.conversation.read", { conversationId });
  assert(history.ok, JSON.stringify(history));
  const wakes = history.items.flatMap(({ wake }) => (wake ? [wake] : []));
  evidence.wakes = wakes;
  assert.deepEqual(
    wakes.map(({ scheduleId }) => scheduleId),
    [oldWake.id, neoWake.id],
  );
  const [, wake] = wakes;
  assert.equal(wake?.title, "Review the scheduled checklist");
  assert.equal(wake?.firedAt, at);
  assert.equal(wake?.summary, "Checklist reviewed.");
  const last = await call<typeof history & { nextBefore: unknown }>("neo.conversation.read", {
    conversationId,
    limit: 1,
  });
  const first = await call<typeof history>("neo.conversation.read", {
    conversationId,
    limit: 1,
    before: last.nextBefore,
  });
  assert.deepEqual([...first.items, ...last.items], history.items);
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
