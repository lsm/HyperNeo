import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import type { Session } from "../../../packages/shared/src/types.ts";

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, "data"));

const sessionId = "failed-send-notice";
const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(run, "data", "daemon.db"),
    }),
    disableWorktrees: true,
  },
  standalone: true,
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  await app.db.createSession({
    id: sessionId,
    title: "Failed send notice",
    workspacePath: run,
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: "active",
    config: { model: "default", maxTokens: 8192, temperature: 1.0 },
    metadata: {},
  } as Session);

  const notified: { messageIds: string[]; status: string }[] = [];
  app.internalEventBus.subscribe(
    "messages.statusChanged",
    (data) => {
      if (data.sessionId === sessionId) notified.push(data);
    },
    { subscriberName: "failed-send-notice" },
  );
  const save = async (status: "enqueued" | "submitted") => {
    const uuid = crypto.randomUUID();
    await app.db.saveUserMessage(
      sessionId,
      {
        type: "user",
        uuid,
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content: `${status} message` },
      },
      status,
    );
    return uuid;
  };
  const statusOf = (uuid: string) =>
    (
      app.db
        .getDatabase()
        .prepare("SELECT send_status FROM sdk_messages WHERE sdk_uuid = ?")
        .get(uuid) as { send_status: string }
    ).send_status;
  const agentSession = await app.sessionManager.getSessionAsync(sessionId, {
    startQuery: false,
  });
  assert(agentSession, "session must attach");

  const stale = await save("submitted");
  const settled = await agentSession.reconcileStrandedDeliveries();
  await Bun.sleep(200);
  assert.equal(settled, 1);
  assert.equal(statusOf(stale), "failed");
  assert.equal(notified.filter((event) => event.status === "failed").length, 1);

  const late = await save("enqueued");
  await app.db.updateSession(sessionId, { status: "archived" });
  await assert.rejects(agentSession.deliverChatMessage(late), /is archived/);
  await Bun.sleep(200);
  assert.equal(statusOf(late), "failed");
  assert.equal(notified.filter((event) => event.status === "failed").length, 2);

  mkdirSync(join(run, "evidence"), { recursive: true });
  writeFileSync(
    join(run, "evidence", "failed-send-notice.json"),
    JSON.stringify({ settled, notified }, null, 2),
  );
} finally {
  await app.cleanup();
}
process.exit(0);
