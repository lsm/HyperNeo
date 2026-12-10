import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Database } from "../../../packages/daemon/src/storage/sqlite-compat.ts";
import { createTables, runMigrations } from "../../../packages/daemon/src/storage/schema/index.ts";

export const matters = 5000,
  todos = 20000,
  now = 1_800_000_000_000,
  minute = 60_000;
const text = (size: number, n: number) => `${n} synthetic words `.repeat(Math.ceil(size / 20));
const isOpen = (matter: number) => matter % 50 === 0;
export const worker = (n: number) => ({ adapter: "hyperneo", id: `worker-${n % 6000}` });

function fill(seed: Database) {
  seed.transaction(() => {
    const ask =
      seed.prepare(`INSERT INTO neo_matters (id, session_id, parent_id, title, request, status, outcome, topic, created_at, updated_at)
      VALUES (?, 'neo', ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (let i = 0; i < matters; i++) {
      const parent = i % 10 === 5 ? `ask-${i - 5}` : null;
      const status = isOpen(i) ? "open" : i % 9 ? "done" : "dropped";
      ask.run(
        `ask-${i}`,
        parent,
        `Ask ${i}`,
        text(3000, i),
        status,
        text(400, i),
        `topic-${i % 40}`,
        now - i * minute,
        now - i * minute,
      );
    }
    const todo =
      seed.prepare(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, instruction, state, report, evidence, approved_at, started_at, finished_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'Done', ?, ?, ?, ?, 1, ?, ?, ?, ?)`);
    const bound = seed.prepare(
      "INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at) VALUES (?, ?, ?, ?)",
    );
    const fact = seed.prepare(
      "INSERT INTO pack_facts (todo_id, pack, key, value_json) VALUES (?, 'core', ?, ?)",
    );
    for (let i = 0; i < todos; i++) {
      const matter = i % matters,
        position = Math.floor(i / matters),
        at = now - i * 5 * minute;
      const state = isOpen(matter)
        ? ["doing", "todo", "blocked", "done"][position]!
        : i % 30
          ? "done"
          : "removed";
      const startedAt = state === "todo" ? null : at;
      todo.run(
        `todo-${i}`,
        `ask-${matter}`,
        position,
        `Todo ${i}`,
        text(1500, i),
        state,
        text(1100, i),
        text(300, i),
        startedAt,
        state === "done" ? at : null,
        at,
        at,
      );
      bound.run(
        `todo-${i}`,
        JSON.stringify(
          i % 2
            ? { verb: "send", ref: worker(i) }
            : { verb: "start", adapter: "hyperneo", place: { folder: "/synthetic" } },
        ),
        state === "todo" ? null : JSON.stringify(worker(i)),
        at,
      );
      fact.run(`todo-${i}`, "nudge", JSON.stringify({ since: at, nudges: 0, live: "done" }));
      if (state === "done" && i % 2)
        fact.run(
          `todo-${i}`,
          "released",
          JSON.stringify({
            ok: 1,
            value: { worktree: { removed: 1, directory: `/synthetic/worker-${i % 6000}` } },
          }),
        );
      fact.run(`todo-${i}`, "worker_reuse", JSON.stringify({ worker: worker(i), compactions: [{ worker: worker(i), turnId: `reset-${i}` }] }));
    }
    const question =
      seed.prepare(`INSERT INTO neo_questions (id, matter_id, text, kind, state, answer, answered_by, answered_at, created_at)
      VALUES (?, ?, ?, 'reply', ?, ?, ?, ?, ?)`);
    for (let i = 0; i < 6000; i++) {
      const waiting = isOpen(i % matters);
      question.run(
        `question-${i}`,
        `ask-${i % matters}`,
        text(600, i),
        waiting ? "open" : "answered",
        waiting ? null : '"yes"',
        waiting ? null : "button",
        waiting ? null : now - i,
        now - i,
      );
    }
    const publication = seed.prepare(
      "INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at) VALUES ('neo', ?, ?, ?)",
    );
    for (let i = 0; i < 20000; i++)
      publication.run(
        `publication-${i}`,
        JSON.stringify({
          fullText: text(1500, i),
          publishedBy: "neo",
          replyTo: [`input-${i % 4900}`],
        }),
        new Date(now - i).toISOString(),
      );
    const input = seed.prepare(
      "INSERT INTO neo_front_inputs (conversation_id, message_id, eligible, owner) VALUES ('neo', ?, 1, 'neo')",
    );
    const said = seed.prepare(
      "INSERT INTO neo_conversation_asks (conversation_id, request_id, payload_json, created_at) VALUES ('neo', ?, ?, ?)",
    );
    for (let i = 0; i < 5000; i++) {
      input.run(`input-${i}`);
      said.run(
        `input-${i}`,
        JSON.stringify({ content: text(800, i) }),
        new Date(now - i).toISOString(),
      );
    }
    const started = seed.prepare(
      "INSERT INTO work_started_sessions (adapter, id, started_at, kind, matter_id, todo_id, machine, folder, archived_at) VALUES ('hyperneo', ?, ?, 'worker', ?, ?, ?, ?, ?)",
    );
    for (let i = 0; i < 6000; i++)
      started.run(
        `worker-${i}`,
        now - i * minute,
        `ask-${i % matters}`,
        `todo-${i}`,
        hostname(),
        `/synthetic/worker-${i}`,
        i % 3 ? now - i * minute : null,
      );
    const session = seed.prepare(
      "INSERT INTO work_sessions (adapter, id, name, status, updated_at, last_activity_at) VALUES ('hyperneo', ?, 'Worker', 'idle', ?, ?)",
    );
    for (let i = 0; i < 25000; i++) session.run(`worker-${i}`, now - i, now - i);
    const delivery =
      seed.prepare(`INSERT INTO work_delivery_inputs (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
      VALUES (?, ?, 'neo', ?, ?, ?, ?, ?)`);
    for (let i = 0; i < 60000; i++)
      delivery.run(
        `input-${i}`,
        `todo-${i % todos}`,
        JSON.stringify({ ref: worker(i) }),
        text(800, i),
        now - i,
        now + 1,
        JSON.stringify({ state: "accepted", ref: worker(i) }),
      );
    const turn =
      seed.prepare(`INSERT INTO work_turns (ref, id, started_at, ended_at, ended, inputs, urls, complete, cursor, final_urls)
      VALUES (?, ?, ?, ?, 'success', '[]', ?, 1, '{}', ?)`);
    const mentioned = seed.prepare(
      "INSERT INTO work_turn_urls (url, ref, turn_id) VALUES (?, ?, ?)",
    );
    for (let i = 0; i < 120000; i++) {
      const url = `https://github.com/synthetic/app/pull/${i % 3000}`,
        session = JSON.stringify(worker(i)),
        at = now - i * minute;
      turn.run(session, `turn-${i}`, at - minute, at, JSON.stringify([url]), JSON.stringify([url]));
      mentioned.run(url.replace("https://", ""), session, `turn-${i}`);
    }
  })();
}

type ReadOp = { name: string; methods: readonly string[]; run: (...args: never[]) => unknown };
export function timeReads(
  name: string,
  reads: readonly (readonly [ReadOp, Record<string, unknown[]>])[],
) {
  const run = process.argv.at(-1)!;
  assert.equal(process.env.NODE_ENV, "test");
  mkdirSync(join(run, "evidence"), { recursive: true });
  const path = join(run, "reads.db");
  const seed = new Database(path);
  runMigrations(seed, () => {});
  createTables(seed);
  fill(seed);
  seed.close();
  const results: { method: string; ms: number; hash: string }[] = [];
  for (const [op, calls] of reads) {
    assert.deepEqual(
      Object.keys(calls).sort(),
      [...op.methods].sort(),
      `${op.name} changed: list its reads here`,
    );
    for (const [method, args] of Object.entries(calls)) {
      const db = new Database(path, { readonly: true });
      const started = performance.now();
      const value = op.run(...([db, { method, args }, undefined] as never[]));
      const ms = Math.round((performance.now() - started) * 10) / 10;
      db.close();
      const answer = JSON.stringify(value) ?? "none";
      const hash = Bun.hash(answer).toString(16);
      results.push({ method: `${op.name}.${method}`, ms, hash });
      console.log(`${String(ms).padStart(8)} ms  ${op.name}.${method}  ${hash}  ${answer.length} chars`);
    }
  }
  writeFileSync(
    join(run, `evidence/${name}.json`),
    JSON.stringify({ bytes: statSync(path).size, results }, null, 2),
  );
  assert.deepEqual(
    results.filter(({ ms }) => ms > 250).map(({ method }) => method),
    [],
    "Reads over 250 ms",
  );
  console.log(`PASS: all ${results.length} reads stay under 250 ms`);
}
