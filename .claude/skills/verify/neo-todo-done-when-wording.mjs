import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const [port, directory] = process.argv.slice(2);
assert(port && directory, 'usage: neo-todo-done-when-wording.mjs <port> <run-dir>');
assert.notEqual(port, '8399');
const run = resolve(directory);
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/data/daemon.db`));
const rpc = (name, input = {}) => {
  const reply = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
  })).reply;
  assert(!reply.error, JSON.stringify(reply));
  return reply.value ?? reply;
};
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const now = Date.now();
const sql = (statement) => execFileSync('sqlite3', [`${run}/data/daemon.db`, statement]);

const opened = rpc('neo.open');
assert(opened.ok);
const ask = crypto.randomUUID();
sql(`INSERT INTO neo_matters(id,session_id,title,request,status,created_at,updated_at) VALUES(${quote(ask)},${quote(opened.sessionId)},'Synthetic wording','Synthetic verification only','open',${now},${now});`);

const todoId = crypto.randomUUID();
const check = { pack: 'coding', kind: 'pr_merged', params: { urls: ['https://github.com/example/project/pull/42'] } };
sql(`INSERT INTO neo_todos(id,matter_id,position,title,done_when,check_json,instruction,state,created_at,updated_at) VALUES(${quote(todoId)},${quote(ask)},0,'Reword the gauge','Pull request merged',${quote(JSON.stringify(check))},'Observe the synthetic pull request.','todo',${now},${now});`);

const evidence = {};
const edited = rpc('neo.todo.edit', { todoId: todoId, doneWhen: 'gauge level reads 6' });
assert.equal(edited.ok, true, JSON.stringify(edited));
assert.equal(edited.todo.doneWhen, 'gauge level reads 6');
evidence.reworded = { todoId: todoId, doneWhen: edited.todo.doneWhen };

mkdirSync(`${run}/evidence`, { recursive: true });
writeFileSync(`${run}/evidence/neo-todo-done-when-wording.json`, JSON.stringify(evidence, null, 1));
console.log('PASS todo done-when wording:', run);
