process.env.HYPERNEO_SPACE ??= "on";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import { NeoRepository } from "../../../packages/daemon/src/storage/repositories/neo-repository.ts";
import { NeoAskTodoRepository } from "../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts";

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.HOME, join(run, "home"));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, "data"));
assert(!existsSync(join(run, "data/daemon.db")));
mkdirSync(join(run, "evidence"), { recursive: true });
const config = getConfig({ port: 0, host: "127.0.0.1", dbPath: join(run, "data/daemon.db") });
const app = await createDaemonApp({ config, verbose: false });
const receipts: unknown[] = [];
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "rpc.ts"), name, JSON.stringify(input)],
    {
      env: { ...process.env, VERIFY_PORT: String(app.server.port) },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const result = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!result.reply.error, JSON.stringify(result));
  receipts.push({ name, input, reply: result.reply });
  return result.reply.value ?? result.reply;
}
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  db.prepare(
    `INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('synthetic-neo', 'synthetic-neo', ?, '2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z', 'active', '{}', '{}')`,
  ).run(join(run, "workspace"));
  new NeoRepository(db).reserveBinding({
    sessionId: "synthetic-neo",
    projectId: null,
    kind: "neo",
  });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: "synthetic-ask",
    sessionId: "synthetic-neo",
    projectId: null,
    originMessageId: null,
    title: "Synthetic plan",
    request: "Choose a deployment",
    createdAt: 1,
  });
  const read = async (questionId: string) =>
    (await rpc("neo.question.get", { questionId })).question;
  const ask = (input: object) =>
    rpc("neo.question.ask", {
      askId: "synthetic-ask",
      kind: "choice",
      options: ["Staging", "Production"],
      retireWhen: { pack: "core", kind: "evidence", params: { path: join(run, "never-written") } },
      ...input,
    });
  const asked = await ask({ text: "Where should it deploy?" });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  const first = await read(asked.question.id);
  assert.equal(first.text, "Where should it deploy?");
  assert.equal(first.confirm, null, "an empty field every card has stays in the reply");
  assert.equal(first.document, null);
  assert.equal(first.answer, null);
  for (const key of ["heldAt", "todoId", "optionDetails", "answerProvenance", "askId", "createdAt"])
    assert(!(key in first), `${key} is left out`);
  const replaced = await ask({
    text: "Where should it deploy now?",
    details: { Staging: "Try it first", Production: "Ship it" },
    replaces: first.id,
  });
  assert.equal(replaced.ok, true, JSON.stringify(replaced));
  assert.equal((await read(first.id)).replacedBy, replaced.question.id);
  assert.deepEqual((await read(replaced.question.id)).optionDetails, {
    Staging: "Try it first",
    Production: "Ship it",
  });
  const missing = await ask({ text: 'Again?', replaces: 'no-such-card' });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /^not_found:/);
  const answered = await rpc("neo.question.answer", {
    questionId: replaced.question.id,
    answer: "Staging",
  });
  assert.equal(answered.ok, true, JSON.stringify(answered));
  const done = await read(replaced.question.id);
  assert.equal(done.state, "answered");
  assert.deepEqual(done.answer, answered.question.answer);
  writeFileSync(join(run, "evidence/observed.json"), JSON.stringify({ receipts }, null, 2));
  console.log(
    "PASS: ask, read, replace and answer a question over RPC; empty optional fields are left out; an unknown card cannot be replaced",
  );
} finally {
  await app.cleanup();
  writeFileSync(join(run, "evidence/cleanup.json"), JSON.stringify({ stopped: true }));
}
