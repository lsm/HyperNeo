import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";
import { invokeOperation } from "../../../packages/daemon/src/lib/operations/invoke.ts";
import type {
  Result,
  WorkDetail,
  WorkStarted,
} from "../../../packages/daemon/src/lib/drivers/types.ts";
import { Database } from "../../../packages/daemon/src/storage/sqlite-compat.ts";
import {
  copilotSession,
  prepareCopilotFixture,
} from "../../../packages/daemon/tests/helpers/copilot-fixture.ts";

const [portText, run] = process.argv.slice(2);
const port = Number(portText);
assert(run && Number.isInteger(port) && port > 0 && port !== 8399);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.HOME, join(run, "home"));
const home = join(run, "home");
prepareCopilotFixture(run);
process.env.COPILOT_CLI_PATH = join(run, "bin/copilot");
const desktop = new Database(join(home, ".copilot/data.db"));
desktop.exec(`
  CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, main_repo_path TEXT);
  CREATE TABLE worktrees (id TEXT PRIMARY KEY, path TEXT);
  CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, updated_at TEXT,
    is_running INTEGER, was_interrupted INTEGER, archived_at TEXT,
    execution_location TEXT, provisional INTEGER);
  CREATE TABLE workspaces (id TEXT PRIMARY KEY, session_id TEXT UNIQUE, project_id TEXT,
    worktree_id TEXT, name TEXT, source_path TEXT, archived_at TEXT,
    host_id TEXT, workspace_type TEXT);
  INSERT INTO projects VALUES ('p', 'Desktop project', '/synthetic/copilot-project');
  INSERT INTO sessions VALUES ('${copilotSession}', 'Interrupted desktop', '2026-11-19T15:00:01Z', 0, 1, NULL, 'local', 0);
  INSERT INTO sessions VALUES ('desktop-archived', 'Archived desktop', '2026-11-19T15:00:02Z', 0, 0, '2026-11-19T15:00:03Z', 'local', 0);
  INSERT INTO workspaces VALUES ('w1', '${copilotSession}', 'p', NULL, 'One', NULL, NULL, 'local', 'folder');
  INSERT INTO workspaces VALUES ('w2', 'desktop-archived', 'p', NULL, 'Two', NULL, NULL, 'local', 'folder');
`);
desktop.close();
globalThis.fetch = (() => {
  throw new Error("External HTTP disabled");
}) as typeof fetch;
process.chdir(run);
const app = await createDaemonApp({
  config: getConfig({
    port,
    host: "127.0.0.1",
    dbPath: join(run, "data/daemon.db"),
    workspaceRoot: join(run, "work"),
  }),
  verbose: false,
});
type Row = {
  id: string;
  name: string;
  status: string;
  archived: number;
  change_seq: number;
};
const rows = () =>
  app.db
    .getDatabase()
    .prepare(
      "SELECT id, name, status, archived, change_seq FROM work_sessions WHERE adapter = 'copilot-cli' ORDER BY id",
    )
    .all() as Row[];
const invoke = async <T>(name: string, input: object) => {
  const outcome = await invokeOperation(
    app.sessionManager.getOperationRegistry(),
    name,
    input,
    { source: "internal" },
  );
  assert(outcome.kind === "completed", JSON.stringify(outcome));
  return outcome.value as T;
};
try {
  const folder = join(run, "work");
  mkdirSync(folder);
  const started = await invoke<Result<WorkStarted>>("work.start", {
    adapter: "copilot-cli",
    copilotClient: "cli",
    title: "Owned row",
    model: "synthetic-model",
    message: "settled",
    place: { machine: hostname(), folder, name: "Fixture" },
  });
  assert(started.ok, JSON.stringify(started));
  const owned = () => rows().find((row) => row.id === started.value.ref.id);
  const seen: string[] = [];
  for (
    let attempt = 0;
    owned()?.status !== "done" && attempt < 100;
    attempt++
  ) {
    const status = owned()?.status;
    if (status && seen.at(-1) !== status) seen.push(status);
    await Bun.sleep(50);
  }
  seen.push(owned()?.status ?? "missing");
  console.log(`owned row statuses observed: ${seen.join(" -> ")}`);
  assert.equal(
    owned()?.status,
    "done",
    "the owned worker wrote its terminal state without a work.status call",
  );
  assert.equal(owned()?.name, "Owned row");
  const status = await invoke<Result<WorkDetail>>("work.status", {
    ref: started.value.ref,
  });
  assert(status.ok && status.value.status === "done");
  for (let attempt = 0; rows().length < 3 && attempt < 200; attempt++)
    await Bun.sleep(100);
  const all = rows();
  console.log(JSON.stringify(all, null, 1));
  assert.deepEqual(
    all
      .filter((row) => row.id !== started.value.ref.id)
      .map(({ id, status, archived }) => [id, status, archived]),
    [
      [copilotSession, "stopped", 0],
      ["desktop-archived", "done", 1],
    ],
  );
  assert.equal(new Set(all.map((row) => row.change_seq)).size, all.length);
  console.log(
    "PASS: owned Copilot worker wrote its own row; Desktop sessions joined the sync with their flags.",
  );
} finally {
  await app.cleanup();
}
