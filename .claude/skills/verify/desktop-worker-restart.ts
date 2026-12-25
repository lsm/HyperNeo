import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const baseline = process.argv.includes('baseline');
const run = resolve(process.argv.at(-1)!);
const home = join(run, 'home');
const dbPath = join(run, 'data/daemon.db');
const evidence = join(run, 'evidence');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(!existsSync(dbPath));
const records = join(home, 'Library/Application Support/Claude/claude-code-sessions/a/s');
const projects = join(home, '.claude/projects');
const turns = join(run, 'turns');
const stopping = join(run, 'stopping');
const restarted = join(run, 'restarted');
for (const dir of [evidence, records, projects, turns]) mkdirSync(dir, { recursive: true });

writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(
  join(run, 'bin/claude'),
  `#!/usr/bin/env bun
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const turns = ${JSON.stringify(turns)};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
if (process.argv.includes('agents')) {
  const live = readdirSync(turns).map((name) => JSON.parse(readFileSync(join(turns, name), 'utf8')));
  console.log(JSON.stringify(live.filter(({ pid }) => alive(pid))));
  process.exit(0);
}
if (!process.argv.includes('--resume')) process.exit(1);
const sessionId = process.argv[process.argv.indexOf('--resume') + 1];
let message = '';
for await (const line of console) {
  message = JSON.parse(line).message.content;
  break;
}
writeFileSync(join(turns, process.pid + '.json'), JSON.stringify({ sessionId, pid: process.pid, status: 'busy' }));
const dir = join(${JSON.stringify(projects)}, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
mkdirSync(dir, { recursive: true });
const append = (type, body) => appendFileSync(join(dir, sessionId + '.jsonl'), JSON.stringify({
  type, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), entrypoint: 'sdk-cli', cwd: process.cwd(), message: body,
}) + '\\n');
const when = async (path) => { while (!existsSync(path)) await new Promise((done) => setTimeout(done, 20)); };
if (process.env.LATE_RESULT) {
  await when(${JSON.stringify(restarted)});
  append('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: 'Exit code 137' }] });
  process.exit(0);
}
append('user', { role: 'user', content: message });
if (message.includes('LONG')) {
  append('assistant', { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] });
  if (message.includes('LATE'))
    spawn(process.argv[0], process.argv.slice(1), { detached: true, stdio: 'ignore', env: { ...process.env, LATE_RESULT: '1' } }).unref();
  await new Promise((done) => setTimeout(done, 600000));
}
append('assistant', { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Finished' }] });
console.log(JSON.stringify({ type: 'result' }));
if (message.includes('BACKGROUND')) {
  await when(${JSON.stringify(stopping)});
  appendFileSync(join(dir, sessionId + '.jsonl'), JSON.stringify({
    type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), sessionId,
    content: '<task-notification><task-id>b</task-id><status>killed</status></task-notification>',
  }) + '\\n');
  await new Promise((done) => setTimeout(done, 600000));
}
`,
  { mode: 0o700 }
);

const workers = ['cut', 'late', 'background', 'finished', 'paused', 'waiting', 'done', 'removed', 'human'] as const;
type Worker = (typeof workers)[number];
const ids = Object.fromEntries(workers.map((name) => [name, crypto.randomUUID()])) as Record<
  Worker,
  string
>;
const ref = (name: Worker) => ({ adapter: 'claude-desktop', id: `local_${ids[name]}` });
const folder = (name: Worker) => join(run, 'work', name);
for (const name of workers) {
  mkdirSync(folder(name), { recursive: true });
  writeFileSync(
    join(records, `local_${ids[name]}.json`),
    JSON.stringify({
      sessionId: `local_${ids[name]}`,
      cliSessionId: ids[name],
      title: `Worker ${name}`,
      cwd: folder(name),
      isArchived: false,
      lastActivityAt: Date.now(),
      permissionMode: 'auto',
    })
  );
}
const received = (name: Worker): string[] => {
  const path = join(projects, folder(name).replace(/[^a-zA-Z0-9]/g, '-'), `${ids[name]}.jsonl`);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type === 'user')
    .map(({ message }) => message.content);
};
const continued = () =>
  Object.fromEntries(
    workers.map((name) => [
      name,
      received(name).filter((text) => text.includes('cut off by a restart')).length,
    ])
  );
const withDb = <T>(use: (db: Database) => T): T => {
  const db = new Database(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    return use(db);
  } finally {
    db.close();
  }
};
const until = async (check: () => boolean, label: string) => {
  const deadline = Date.now() + 90_000;
  while (!check()) {
    assert(Date.now() < deadline, `timed out: ${label}`);
    await Bun.sleep(100);
  }
};

const seed = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath }),
  verbose: false,
});
try {
  await seed.jobProcessor.stop();
  const root = 'neo:10000000-0000-4000-8000-000000012900';
  const at = new Date().toISOString();
  await seed.db.createSession({
    id: root,
    title: 'Synthetic Neo',
    workspacePath: run,
    createdAt: at,
    lastActiveAt: at,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const db = seed.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const now = Date.now();
  for (const name of workers) {
    if (name === 'human') continue;
    todos.openMatter({
      id: `ask-${name}`,
      projectId: null,
      sessionId: root,
      originMessageId: null,
      title: `Ask ${name}`,
      request: 'Synthetic work',
      createdAt: now,
    });
    const todo = todos.addTodo(
      name,
      `ask-${name}`,
      { title: `Todo ${name}`, doneWhen: 'Observed', check: null, instruction: 'Synthetic work', named: null },
      now
    );
    sessions.bind(todo.id, { ...ref(name), name, label: name, provider: 'Claude', link: null }, now);
    todos.updateTodo(todo, { state: 'doing', startedAt: now }, now);
  }
} finally {
  await seed.cleanup();
}

const portProbe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
const port = portProbe.port;
await portProbe.stop(true);
assert.notEqual(port, 8399);
let daemon: ChildProcess | undefined;
const start = async () => {
  const child = spawn(
    process.execPath,
    ['run', 'packages/cli/main.ts', '--port', String(port), '--host', '127.0.0.1', '--db-path', dbPath],
    { detached: true, stdio: 'inherit' }
  );
  daemon = child;
  rmSync(stopping, { force: true });
  setTimeout(() => writeFileSync(restarted, ''), 300);
  const deadline = Date.now() + 120_000;
  while (!(await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false))) {
    assert(child.exitCode === null && Date.now() < deadline, 'daemon became ready');
    await Bun.sleep(200);
  }
  rmSync(restarted, { force: true });
};
const stop = async () => {
  const child = daemon!;
  const exited = new Promise((done) => child.once('exit', done));
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await Promise.race([exited, Bun.sleep(20_000)]);
  }
  writeFileSync(stopping, '');
  await Bun.sleep(300);
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {}
  daemon = undefined;
  await Bun.sleep(500);
};
const rpc = async (name: string, input: unknown) => {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(port) },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const reply = JSON.parse(await new Response(proc.stdout).text()).reply;
  assert.equal(await proc.exited, 0);
  return reply;
};
const send = async (name: Worker, message: string) => {
  const reply = await rpc('work.send', { ref: ref(name), message });
  assert(reply.ok === true, JSON.stringify(reply));
  await until(() => received(name).some((text) => text.includes(message)), `${name} got ${message}`);
};
const refreshes = async (count: number) => {
  for (let done = 0; done < count; done++) {
    let id: string | undefined;
    await until(() => {
      id = withDb(
        (db) =>
          db
            .query<{ id: string }, []>(
              "SELECT id FROM job_queue WHERE queue = 'neo.work.driver.refresh' AND status = 'pending' LIMIT 1"
            )
            .get()?.id
      );
      return id !== undefined;
    }, 'a refresh is scheduled');
    withDb((db) => db.query('UPDATE job_queue SET run_at = 0 WHERE id = ?').run(id!));
    await until(
      () =>
        withDb(
          (db) =>
            db.query<{ status: string }, [string]>('SELECT status FROM job_queue WHERE id = ?').get(id!)
              ?.status
        ) === 'completed',
      'the refresh completes'
    );
  }
};

const none = Object.fromEntries(workers.map((name) => [name, 0]));
const once = { cut: 1, late: 1, background: 1 };
const observed: Record<string, unknown> = { baseline };
try {
  await start();
  const turn = { finished: 'Short turn', late: 'LONG turn, LATE result', background: 'BACKGROUND turn' };
  for (const name of workers) await send(name, turn[name as keyof typeof turn] ?? 'LONG turn');
  const group = String(daemon!.pid);
  observed.turnsInDaemonGroup = Bun.spawnSync(['/bin/ps', '-axo', 'pgid=,command='])
    .stdout.toString()
    .split('\n')
    .filter((line) => line.trim().startsWith(`${group} `) && line.includes('--resume')).length;
  assert.equal(observed.turnsInDaemonGroup, 8, 'the running turns share the daemon process group');
  observed.beforeRestart = await rpc('work.status', { ref: ref('cut') });
  await stop();
  withDb((db) => {
    const todos = new NeoAskTodoRepository(db as never);
    const now = Date.now();
    for (const [name, patch] of [
      ['paused', { state: 'blocked', blockedBy: 'held', blockedReason: 'Paused' }],
      ['waiting', { state: 'blocked', blockedBy: 'waiting', wait: { since: now } }],
      ['done', { state: 'done', evidence: 'Observed', finishedAt: now }],
      ['removed', { state: 'removed', finishedAt: now }],
    ] as const)
      todos.updateTodo(todos.getTodo(name)!, patch, now);
  });
  await start();
  observed.afterRestart = await rpc('work.status', { ref: ref('cut') });
  const expected = { ...none, ...(baseline ? { cut: 1 } : once) };
  await until(
    () => Object.entries(expected).every(([name, count]) => continued()[name] >= count),
    'the cut workers are continued'
  );
  await refreshes(3);
  if (baseline) await Bun.sleep(30_000);
  observed.firstRestart = continued();
  assert.deepEqual(observed.firstRestart, expected);
  if (!baseline) {
    for (const restart of ['secondRestart', 'thirdRestart']) {
      await stop();
      await start();
      await refreshes(3);
      observed[restart] = continued();
      assert.deepEqual(observed[restart], { ...none, ...once });
    }
    await send('cut', 'Another LONG turn');
    await stop();
    await start();
    await until(() => continued().cut === 2, 'a new interruption is continued');
    await refreshes(3);
    observed.newInterruption = continued();
    assert.deepEqual(observed.newInterruption, { ...none, ...once, cut: 2 });
  }
  observed.verified = true;
} finally {
  if (daemon) await stop();
  observed.received = Object.fromEntries(workers.map((name) => [name, received(name)]));
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
}
process.exit(0);
