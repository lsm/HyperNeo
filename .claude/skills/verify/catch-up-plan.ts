// Time the worker-turn catch-up candidate query on a synthetic history.
// Usage: bun .claude/skills/verify/catch-up-plan.ts [openTodos] [inputsPerTodo]
// Builds an in-memory DB from the schema; never opens a real database.
import { WorkDeliveryInputRepository } from '../../../packages/daemon/src/storage/repositories/work-delivery-input-repository.ts';
import { createTables, runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const open = Number(process.argv[2] ?? 200);
const perTodo = Number(process.argv[3] ?? 40);
const finished = open * 10;
const db = new Database(':memory:');
runMigrations(db, () => {});
createTables(db);
db.exec('PRAGMA foreign_keys = OFF');
const now = Date.now();
db.exec(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
  VALUES ('open', 'neo', 't', 'r', 'open', 1, 1), ('shut', 'neo', 't', 'r', 'done', 1, 1)`);
const todo = db.prepare(`INSERT INTO neo_todos
  (id, matter_id, position, title, done_when, state, created_at, updated_at, finished_at)
  VALUES (?, ?, 0, 't', 'd', ?, 1, ?, ?)`);
const input = db.prepare(`INSERT INTO work_delivery_inputs
  (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
  VALUES (?, ?, 'neo', ?, 'work', 1, 2, ?)`);
db.exec('BEGIN');
for (let t = 0; t < open + finished; t++) {
  const id = `todo-${t}`;
  const live = t < open;
  const at = live ? 1 : t % 2 ? now : 1;
  todo.run(id, live ? 'open' : 'shut', live ? 'doing' : 'done', at, live ? null : at);
  const ref = { adapter: 'hyperneo', id: `worker-${t}` };
  for (let i = 0; i < perTodo; i++) {
    const notice = i % 4 === 0;
    input.run(
      `${id}-${i}`,
      notice ? null : id,
      JSON.stringify({ verb: 'send', ref, ...(notice ? { noticeTodoId: id } : {}) }),
      JSON.stringify({ ref })
    );
  }
}
db.exec('COMMIT');
db.exec('ANALYZE');
const repo = new WorkDeliveryInputRepository(db);
const started = performance.now();
const refs = repo.catchUpWorkerRefs(now - 60_000);
const ms = Math.round(performance.now() - started);
console.log(
  JSON.stringify({ open, finished, inputs: (open + finished) * perTodo, refs: refs.length, ms })
);
db.close();
if (ms > 500) throw new Error(`catch-up candidates took ${ms} ms; the join should be indexed`);
