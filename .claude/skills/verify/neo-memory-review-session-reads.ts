import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { createDaemonApp } from "../../../packages/daemon/src/app.ts";
import { getConfig } from "../../../packages/daemon/src/config.ts";

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.HOME, join(run, "home"));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, "data"));
const app = await createDaemonApp({
  config: getConfig({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(run, "data/daemon.db"),
  }),
  verbose: false,
});
try {
  const raw = app.db.getDatabase();
  const prepare = raw.prepare;
  let mainReads = 0;
  raw.prepare = function (sql, options) {
    if (
      /FROM neo_session_bindings WHERE kind/i.test(sql) &&
      /\/lib\/rpc-handlers\/index\./.test(new Error().stack ?? "")
    )
      mainReads++;
    return prepare.call(this, sql, options);
  };
  try {
    for (let i = 0; i < 20; i++) {
      await app.internalEventBus.publishAsync("neo.changed", {});
      await new Promise((done) => setTimeout(done, 20));
    }
    await new Promise((done) => setTimeout(done, 500));
    console.log(JSON.stringify({ mainReads }));
    assert.equal(mainReads, 0);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await app.cleanup();
}
