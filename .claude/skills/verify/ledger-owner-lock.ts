import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import {
  createTables,
  runMigrations,
} from '../../../packages/daemon/src/storage/schema/index.ts';
import { createCodingPackTables } from '../../../packages/daemon/src/lib/neo/packs/coding/schema/coding-tables.ts';
import {
  bindGateway,
  DbGateway,
} from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';

const PRS = 5000;
const OPEN = 35;
const SESSIONS = 750;
const TURNS = 120_000;
const MENTIONING_TURNS = 30_000;
const DELIVERIES = 30_000;
const TODOS = 20_000;
const BOUND_TODOS = 3_000;
const WAIT_BUDGET_MS = 250;

const run = process.argv.at(-1)!;
const path = join(run, 'ledger.db');
const db = new Database(path);
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL');
runMigrations(db, () => {});
createTables(db);
createCodingPackTables(db);

const prUrl = (number: number) => `https://github.com/example/repo/pull/${number}`;
const refKey = (index: number) => JSON.stringify({ adapter: 'hyperneo', id: `worker-${index}` });
db.transaction(() => {
  const pr = db.prepare(`INSERT INTO pack_coding_pr_ledger
    (repo, number, title, branch, head, state, state_since, read_at, created_at)
    VALUES ('example/repo', ?, 'Change', 'work', 'head', ?, 1, 1, ?)`);
  for (let i = 0; i < PRS; i++)
    pr.run(i + 1, i >= PRS - OPEN ? 'waiting_review' : 'merged', i * 10 + 5);
  const turn = db.prepare(`INSERT INTO work_turns
    (ref, id, started_at, ended_at, ended, inputs, urls, final_urls, complete, cursor)
    VALUES (?, ?, ?, ?, 'success', ?, ?, ?, 1, ?)`);
  const link = db.prepare(
    'INSERT OR IGNORE INTO work_turn_urls (url, ref, turn_id) VALUES (?, ?, ?)'
  );
  for (let i = 0; i < TURNS; i++) {
    const ref = refKey(i % SESSIONS);
    const urls =
      i < MENTIONING_TURNS ? [prUrl(1 + (i % PRS)), prUrl(1 + ((i * 7) % PRS))] : [];
    for (const url of urls) link.run(url.replace('https://', ''), ref, `turn-${i}`);
    turn.run(
      ref,
      `turn-${i}`,
      i * 10,
      i * 10 + 9,
      JSON.stringify([`input-${i}`]),
      JSON.stringify(urls),
      JSON.stringify(urls.slice(0, 1)),
      JSON.stringify({ seq: i })
    );
  }
  const delivery = db.prepare(`INSERT INTO work_delivery_inputs
    (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at)
    VALUES (?, NULL, 'neo', ?, ?, ?, ?)`);
  for (let i = 0; i < DELIVERIES; i++)
    delivery.run(
      `delivery-${i}`,
      JSON.stringify({ verb: 'send', ref: JSON.parse(refKey(i % SESSIONS)) }),
      'm'.repeat(600),
      i,
      i + 1
    );
  db.prepare(`INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at)
    VALUES ('ask', 'neo', 'Ask', 'Request', 1, 1)`).run();
  const todo = db.prepare(`INSERT INTO neo_todos
    (id, matter_id, position, title, done_when, check_json, state, report, created_at, updated_at)
    VALUES (?, 'ask', ?, 'Change', 'Merged', ?, 'done', ?, 1, 1)`);
  const bound = db.prepare('INSERT INTO neo_todo_sessions (todo_id, target, ref) VALUES (?, ?, ?)');
  const fact = db.prepare(`INSERT INTO pack_facts (todo_id, pack, key, value_json)
    VALUES (?, 'core', 'worker_reuse', '{"compactions":[]}')`);
  for (let i = 0; i < TODOS; i++) {
    const check = { pack: 'coding', kind: 'pr_merged', params: { urls: [prUrl(PRS + i)] } };
    todo.run(`todo-${i}`, i, JSON.stringify(check), 'r'.repeat(900));
    if (i >= BOUND_TODOS) continue;
    const ref = JSON.parse(refKey(i % SESSIONS));
    bound.run(`todo-${i}`, JSON.stringify({ verb: 'send', ref }), JSON.stringify(ref));
    fact.run(`todo-${i}`);
  }
})();

const gateway = new DbGateway(path, null);
bindGateway(db, gateway);
db.exec('PRAGMA busy_timeout = 60000');
const ledger = new CodingPrLedgerRepository(db);
await ledger.readHealth('example/repo');
let longestWriteWaitMs = 0;
const otherWriter = setInterval(() => {
  const asked = performance.now();
  db.exec('BEGIN IMMEDIATE; COMMIT');
  longestWriteWaitMs = Math.max(longestWriteWaitMs, Math.round(performance.now() - asked));
}, 5);
const started = performance.now();
const facts = await ledger.readOwnerFacts();
const readMs = Math.round(performance.now() - started);
const repeatMs: number[] = [];
for (let i = 0; i < 2; i++) {
  const start = performance.now();
  const next = await ledger.readOwnerFacts();
  repeatMs.push(Math.round(performance.now() - start));
  if (JSON.stringify(next) !== JSON.stringify(facts)) throw new Error('Owner facts changed on replay');
}
const saving = performance.now();
await ledger.write('assignOwners', facts);
const saveMs = Math.round(performance.now() - saving);
clearInterval(otherWriter);
const turnOwners = db
  .prepare(`SELECT count(*) AS n FROM pack_coding_pr_ledger
    WHERE number < ? AND json_extract(owner, '$.id') = 'worker-' || ((number - 1) % ?)`)
  .get(PRS, SESSIONS) as { n: number };
const namedPr = facts.find(({ url }) => url === prUrl(PRS));
const saved = db.prepare('SELECT owner FROM pack_coding_pr_ledger WHERE number = ?')
  .get(PRS) as { owner: string };
const namedMatches = namedPr?.named === refKey(0) && saved.owner === namedPr.named;
const owned = turnOwners.n + Number(namedMatches);
const evidence = {
  prs: PRS, turns: TURNS, deliveries: DELIVERIES, owned, readMs, repeatMs, saveMs, longestWriteWaitMs,
  namedPr: { number: PRS, producer: namedPr?.producer?.id, owner: JSON.parse(saved.owner)?.id },
};
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'evidence', 'ledger-owner-lock.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence));
await gateway.close();
db.close();
if (namedPr?.producer?.id !== `worker-${(PRS - 1) % SESSIONS}`)
  throw new Error('FAIL: wrong producer for the PR named by todo-0');
if (!namedMatches) throw new Error('FAIL: the explicit owner from todo-0 did not take precedence');
if (owned !== PRS) throw new Error(`FAIL: ${owned} of ${PRS} pull requests got the expected owner`);
if (Math.max(readMs, ...repeatMs) >= 250) throw new Error('FAIL: owner read took at least 250 ms');
if (longestWriteWaitMs > WAIT_BUDGET_MS)
  throw new Error(`FAIL: another write waited ${longestWriteWaitMs} ms, budget ${WAIT_BUDGET_MS} ms`);
console.log('PASS: every pull request got its owner while other writes kept going');
