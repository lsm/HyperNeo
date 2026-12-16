import assert from "node:assert/strict";
import { join } from "node:path";
import { Database } from "../../../packages/daemon/src/storage/sqlite-compat.ts";
import { CodingTurnPrRepository, codingTurnPrReads } from "../../../packages/daemon/src/lib/neo/packs/coding/turn-prs.ts";

import { timeReads } from "./large-todo-fixture.ts";

timeReads("unmatched-turns", [
  [codingTurnPrReads, { own: ["todo-51"], mentions: [["https://github.com/synthetic/app/pull/7"]] }],
]);

const db = new Database(join(process.argv.at(-1)!, "reads.db"), { readonly: true });
try {
  const prepare = db.prepare;
  let scans = 0;
  db.prepare = function (sql, options) {
    if (sql.includes("'worker_reuse'")) scans++;
    return prepare.call(this, sql, options);
  };
  const turns = new CodingTurnPrRepository(db);
  const started = performance.now();
  assert.deepEqual(turns.own("unassigned"), []);
  assert.deepEqual(turns.mentions(["https://github.com/synthetic/app/pull/999999"]), {
    turns: [],
    todos: {},
  });
  console.log(JSON.stringify({ unmatchedMs: performance.now() - started, scans }));
  assert.equal(scans, 0);
} finally {
  db.close();
}
