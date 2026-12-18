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
    if (/FROM neo_pack_preferences/i.test(sql)) mainReads++;
    return prepare.call(this, sql, options);
  };
  try {
    await app.jobProcessor.stop();
    raw
      .prepare(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
       INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       SELECT 'synthetic', 'repo', 'repo-'||i, 'routes', '[]', 'proof', i FROM n`,
      )
      .run();
    await new Promise((done) =>
      setTimeout(done, Number(process.env.PROOF_IDLE_MS ?? 40_000)),
    );
    console.log(JSON.stringify({ mainReads }));
    assert.equal(mainReads, 0);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await app.cleanup();
}
