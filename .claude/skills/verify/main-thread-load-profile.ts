import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import { createLocalSocket } from "../../../packages/daemon/src/lib/pairing/local-credential.ts";
import {
  MessageHub,
  WebSocketClientTransport,
} from "../../../packages/shared/src/mod.ts";

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.HOME, join(run, "home"));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, "data"));
mkdirSync(join(run, "workspace"));
const sessions = 200;
const perSession = 1500;
const jobs = 200_000;
const app = await createDaemonApp({
  config: getConfig({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(run, "data/daemon.db"),
  }),
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) =>
    createLocalSocket(address, join(run, "data/local-rpc.credential")),
});
try {
  const hub = new MessageHub({ defaultSessionId: "global" });
  hub.registerTransport(transport);
  await transport.initialize();
  const raw = app.db.getDatabase();
  const at = new Date(Date.now() - 3_600_000).toISOString();
  for (let i = 1; i <= sessions; i++)
    await app.db.createSession({
      id: `synthetic-${i}`,
      title: `Synthetic ${i}`,
      workspacePath: join(run, "workspace"),
      createdAt: at,
      lastActiveAt: at,
      status: "active",
      config: { queryMode: "manual" },
      metadata: {
        messageCount: perSession,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    });
  raw.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${sessions * perSession})
    INSERT INTO sdk_messages(id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid, consumed_seq, is_terminal, first_block_type)
    SELECT 'm'||i, 'synthetic-'||(1+i%${sessions}), CASE WHEN i%2=0 THEN 'user' ELSE 'assistant' END,
      json_object('type', CASE WHEN i%2=0 THEN 'user' ELSE 'assistant' END, 'uuid', 'u'||i,
        'message', json_object('content', json_array(json_object('type','text','text', printf('%0600d', i))))),
      strftime('%Y-%m-%dT%H:%M:%fZ', 1.7e9 + i, 'unixepoch'), 'consumed', 'u'||i, 1, 0, 'text' FROM n`);
  raw.exec(`INSERT INTO message_search_content (kind, source_id, message_id, session_id, message_type, title, body, timestamp)
    SELECT 'message', id, sdk_uuid, session_id, message_type, 'Synthetic ' || session_id,
      'synthetic deployment note number ' || substr(id, 2) || ' about the release', 1700000000000 + CAST(substr(id, 2) AS INTEGER) FROM sdk_messages`);
  raw.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${jobs})
    INSERT INTO job_queue(id, queue, payload, run_at, created_at, status)
    SELECT 'job'||i, CASE WHEN i%3=0 THEN 'message_delivery' ELSE 'mailbox' END,
      json_object('sessionId', 'synthetic-'||(1+i%${sessions}), 'messageUuid', 'u'||i), i, i, 'completed' FROM n`);
  raw.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO spaces (id, slug, workspace_path, name, status, created_at, updated_at)
    SELECT 'space-'||i, 'space-'||i, '/synthetic/'||i, 'Space '||i, CASE WHEN i%5=0 THEN 'archived' ELSE 'active' END, i, i FROM n`);

  let lastTick = performance.now();
  const blocks: number[] = [];
  const timer = setInterval(() => {
    const now = performance.now();
    blocks.push(now - lastTick - 10);
    lastTick = now;
  }, 10);
  const slow: { ms: number; sql: string }[] = [];
  const prepare = raw.prepare;
  raw.prepare = function (sql, options) {
    const statement = prepare.call(this, sql, options);
    return new Proxy(statement, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (!["get", "all", "run", "values"].includes(String(key)))
          return value.bind(target);
        return (...args: unknown[]) => {
          const start = performance.now();
          try {
            return value.apply(target, args);
          } finally {
            const ms = performance.now() - start;
            if (ms >= 20)
              slow.push({ ms, sql: sql.replace(/\s+/g, " ").slice(0, 160) });
          }
        };
      },
    });
  } as typeof raw.prepare;

  const requests: [string, unknown][] = [
    ["session.get", { sessionId: "synthetic-7" }],
    ["message.sdkMessages", { sessionId: "synthetic-7", limit: 100 }],
    ["message.count", { sessionId: "synthetic-7" }],
    ["message.sessionTranscript", { sessionId: "synthetic-7" }],
    ["session.messages.byStatus", { sessionId: "synthetic-7", status: "consumed" }],
    ["message.search", { query: "deployment", limit: 20 }],
    ["workspace.history", {}],
    ["space.listWithTasks", { includeArchived: false, summary: true }],
    ["models.list", {}],
  ];
  const latency: Record<string, number> = {};
  const errors: Record<string, string> = {};
  let searchHits = 0;
  for (let round = 0; round < 3; round++) {
    await Promise.all(
      requests.map(async ([method, params]) => {
        const start = performance.now();
        try {
          const result = await hub.request(method, params);
          if (method === "message.search")
            searchHits = (result as { results: unknown[] }).results.length;
        } catch (error) {
          errors[method] = String((error as Error).message).slice(0, 120);
        }
        latency[method] = Math.max(
          latency[method] ?? 0,
          Math.round(performance.now() - start),
        );
      }),
    );
  }
  await new Promise((done) => setTimeout(done, 50));
  clearInterval(timer);
  raw.prepare = prepare;
  slow.sort((a, b) => b.ms - a.ms);
  const worstBlockMs = Math.round(Math.max(0, ...blocks));
  console.log(
    JSON.stringify(
      {
        worstBlockMs,
        searchHits,
        blocksOver250: blocks.filter((ms) => ms > 250).length,
        blocksOver1000: blocks.filter((ms) => ms > 1000).length,
        latencyMs: latency,
        errors,
        slowMainThreadStatements: slow
          .slice(0, 8)
          .map((s) => ({ ms: Math.round(s.ms), sql: s.sql })),
      },
      null,
      1,
    ),
  );
  assert.deepEqual(errors, {});
  assert.ok(searchHits > 0, "the search returned no matches");
  assert.ok(worstBlockMs < 250, `the event loop blocked for ${worstBlockMs} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
