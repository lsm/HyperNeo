import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { neoTodoReads } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { neoTodoSessionReads } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
mkdirSync(join(run, 'evidence'), { recursive: true });
const path = join(run, 'todo-reads.db');
const seed = new Database(path);
runMigrations(seed, () => {});
createTables(seed);
const matters = 5000, todos = 20000, now = 1_800_000_000_000, minute = 60_000;
const text = (size: number, n: number) => `${n} synthetic words `.repeat(Math.ceil(size / 20));
const isOpen = (matter: number) => matter % 50 === 0;
const worker = (n: number) => ({ adapter: 'hyperneo', id: `worker-${n % 6000}` });
seed.transaction(() => {
  const ask = seed.prepare(`INSERT INTO neo_matters (id, session_id, parent_id, title, request, status, outcome, topic, created_at, updated_at)
    VALUES (?, 'neo', ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (let i = 0; i < matters; i++) {
    const parent = i % 10 === 5 ? `ask-${i - 5}` : null;
    const status = isOpen(i) ? 'open' : i % 9 ? 'done' : 'dropped';
    ask.run(`ask-${i}`, parent, `Ask ${i}`, text(3000, i), status, text(400, i), `topic-${i % 40}`, now - i * minute, now - i * minute);
  }
  const todo = seed.prepare(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, instruction, state, report, evidence, approved_at, started_at, finished_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'Done', ?, ?, ?, ?, 1, ?, ?, ?, ?)`);
  const bound = seed.prepare('INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at) VALUES (?, ?, ?, ?)');
  const fact = seed.prepare("INSERT INTO pack_facts (todo_id, pack, key, value_json) VALUES (?, 'core', ?, ?)");
  for (let i = 0; i < todos; i++) {
    const matter = i % matters, position = Math.floor(i / matters), at = now - i * 5 * minute;
    const state = isOpen(matter) ? ['doing', 'todo', 'blocked', 'done'][position]! : i % 30 ? 'done' : 'removed';
    const startedAt = state === 'todo' ? null : at;
    todo.run(`todo-${i}`, `ask-${matter}`, position, `Todo ${i}`, text(1500, i), state, text(1100, i), text(300, i), startedAt, state === 'done' ? at : null, at, at);
    bound.run(`todo-${i}`, JSON.stringify({ verb: 'send', ref: worker(i) }), state === 'todo' ? null : JSON.stringify(worker(i)), at);
    fact.run(`todo-${i}`, 'nudge', JSON.stringify({ since: at, nudges: 0, live: 'done' }));
    fact.run(`todo-${i}`, 'worker_reuse', JSON.stringify({ worker: worker(i), compactions: [] }));
  }
  const question = seed.prepare(`INSERT INTO neo_questions (id, matter_id, text, kind, state, answer, answered_by, answered_at, created_at)
    VALUES (?, ?, ?, 'reply', ?, ?, ?, ?, ?)`);
  for (let i = 0; i < 6000; i++) {
    const waiting = isOpen(i % matters);
    question.run(`question-${i}`, `ask-${i % matters}`, text(600, i), waiting ? 'open' : 'answered', waiting ? null : '"yes"', waiting ? null : 'button', waiting ? null : now - i, now - i);
  }
  const publication = seed.prepare("INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at) VALUES ('neo', ?, ?, ?)");
  for (let i = 0; i < 20000; i++)
    publication.run(`publication-${i}`, JSON.stringify({ fullText: text(1500, i), publishedBy: 'neo', replyTo: [`input-${i % 4900}`] }), new Date(now - i).toISOString());
  const input = seed.prepare("INSERT INTO neo_front_inputs (conversation_id, message_id, eligible, owner) VALUES ('neo', ?, 1, 'neo')");
  const said = seed.prepare("INSERT INTO neo_conversation_asks (conversation_id, request_id, payload_json, created_at) VALUES ('neo', ?, ?, ?)");
  for (let i = 0; i < 5000; i++) {
    input.run(`input-${i}`);
    said.run(`input-${i}`, JSON.stringify({ content: text(800, i) }), new Date(now - i).toISOString());
  }
  const started = seed.prepare("INSERT INTO work_started_sessions (adapter, id, started_at, kind, matter_id, todo_id) VALUES ('hyperneo', ?, ?, 'worker', ?, ?)");
  for (let i = 0; i < 6000; i++) started.run(`worker-${i}`, now - i * minute, `ask-${i % matters}`, `todo-${i}`);
  const session = seed.prepare("INSERT INTO work_sessions (adapter, id, name, status, updated_at, last_activity_at) VALUES ('hyperneo', ?, 'Worker', 'idle', ?, ?)");
  for (let i = 0; i < 25000; i++) session.run(`worker-${i}`, now - i, now - i);
  const delivery = seed.prepare(`INSERT INTO work_delivery_inputs (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
    VALUES (?, ?, 'neo', ?, ?, ?, ?, ?)`);
  for (let i = 0; i < 60000; i++)
    delivery.run(`input-${i}`, `todo-${i % todos}`, JSON.stringify({ ref: worker(i) }), text(800, i), now - i, now + 1, JSON.stringify({ state: 'accepted', ref: worker(i) }));
})();
seed.close();

const ref = worker(50);
const openIds = Array.from({ length: matters / 50 }, (_, i) => `ask-${i * 50}`);
const matterCalls: Record<string, unknown[]> = {
  getQuestion: ['question-50'],
  standaloneQuestions: [],
  getTodo: ['todo-50'],
  getCheckable: ['todo-50'],
  getMatter: ['ask-50'],
  openQuestionChecks: [],
  snapshot: [undefined, 60, true, undefined, [], { id: 'neo', readAnswers: true }],
  planContext: [true],
  doneTodoFacts: ['ask-50'],
  matterFacts: [{ matterId: 'ask-50' }],
  listCheckable: [],
  listLiveBreakdowns: [],
  listAwaitingNeoDecision: [],
  listOpenMatters: [],
  listTodosForMatters: [openIds],
  listFamilyTodos: ['ask-50'],
  followedRefs: [],
  listStalledMatters: [now],
  listGoalMatters: ['none'],
  todoLinks: [openIds.map((id) => id.replace('ask', 'todo'))],
};
const sessionCalls: Record<string, unknown[]> = {
  readCard: ['todo-50'],
  unrecordedStarts: [],
  startRecovery: ['todo-50'],
  awaitingReports: [],
  nudgeContext: ['todo-50'],
  nudgeFacts: ['todo-50'],
  stopContext: ['todo-50'],
  queueFacts: [],
  neoStepFacts: [{ includeFinishedAsks: true }],
  workerName: [ref],
  syncedActivity: [],
  syncedLive: [ref],
  wasNamedByHuman: [ref],
  finishedWorkers: [now - 7 * 24 * 60 * minute],
  otherReleases: ["todo-50"],
  reuseFacts: ['todo-50'],
  reusesMatterWorker: ['todo-5050'],
  cleanWorkerFacts: ['todo-50'],
  startedIdentity: [ref],
};
const results: { method: string; ms: number; hash: string }[] = [];
for (const [op, calls] of [
  [neoTodoReads, matterCalls],
  [neoTodoSessionReads, sessionCalls],
] as const) {
  assert.deepEqual(Object.keys(calls).sort(), [...op.methods].sort(), `${op.name} changed: list its reads here`);
  for (const [method, args] of Object.entries(calls)) {
    const db = new Database(path, { readonly: true });
    const started = performance.now();
    const value = op.run(db, { method, args } as never, undefined as never);
    const ms = Math.round((performance.now() - started) * 10) / 10;
    db.close();
    const hash = Bun.hash(JSON.stringify(value) ?? 'none').toString(16);
    results.push({ method: `${op.name}.${method}`, ms, hash });
    console.log(`${String(ms).padStart(8)} ms  ${op.name}.${method}  ${hash}`);
  }
}
results.sort((a, b) => b.ms - a.ms);
writeFileSync(join(run, 'evidence/todo-read-cost.json'), JSON.stringify({ bytes: statSync(path).size, results }, null, 2));
assert.deepEqual(results.filter(({ ms }) => ms > 250).map(({ method }) => method), [], 'Todo reads over 250 ms');
console.log(`PASS: all ${results.length} todo reads stay under 250 ms`);
