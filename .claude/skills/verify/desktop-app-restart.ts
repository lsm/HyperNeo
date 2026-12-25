import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const registrations = join(home, '.claude/sessions');
const turns = join(run, 'turns');
for (const dir of [evidence, records, projects, registrations, turns])
  mkdirSync(dir, { recursive: true });

writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(
  join(run, 'bin/claude'),
  `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const dir = join(${JSON.stringify(projects)}, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
mkdirSync(dir, { recursive: true });
const append = (type, body) => appendFileSync(join(dir, sessionId + '.jsonl'), JSON.stringify({
  type, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), entrypoint: 'sdk-cli', cwd: process.cwd(), message: body,
}) + '\\n');
append('user', { role: 'user', content: message });
append('assistant', { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Finished' }] });
console.log(JSON.stringify({ type: 'result' }));
`,
  { mode: 0o700 }
);

const workers = ['gone', 'restarted', 'same', 'interrupted', 'finished', 'held'] as const;
type Worker = (typeof workers)[number];
const withTodo: Worker[] = ['gone', 'interrupted', 'finished', 'held'];
const ids = Object.fromEntries(workers.map((name) => [name, crypto.randomUUID()])) as Record<
  Worker,
  string
>;
const ref = (name: Worker) => ({ adapter: 'claude-desktop', id: `local_${ids[name]}` });
const folder = (name: Worker) => join(run, 'work', name);
const transcript = (name: Worker) =>
  join(projects, folder(name).replace(/[^a-zA-Z0-9]/g, '-'), `${ids[name]}.jsonl`);
for (const name of workers) {
  mkdirSync(folder(name), { recursive: true });
  mkdirSync(join(transcript(name), '..'), { recursive: true });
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
const received = (name: Worker): string[] =>
  readFileSync(transcript(name), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type === 'user')
    .map(({ message }) => message.content);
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
  const root = 'neo:10000000-0000-4000-8000-000000013192';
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
  for (const name of withTodo) {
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
    todos.updateTodo(
      todo,
      name === 'held'
        ? { state: 'blocked', blockedBy: 'held', blockedReason: 'Paused', startedAt: now }
        : { state: 'doing', startedAt: now },
      now
    );
  }
} finally {
  await seed.cleanup();
}

const portProbe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
const port = portProbe.port;
await portProbe.stop(true);
assert.notEqual(port, 8399);
const holders: ChildProcess[] = [];
let daemon: ChildProcess | undefined;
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
const holdSession = (name: Worker, startedAt: number) => {
  const holder = spawn('/bin/sleep', ['600'], { stdio: 'ignore' });
  holders.push(holder);
  const pid = holder.pid!;
  writeFileSync(join(turns, `${pid}.json`), JSON.stringify({ sessionId: ids[name], pid, status: 'idle' }));
  writeFileSync(
    join(registrations, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId: ids[name],
      procStart: new Date(startedAt).toUTCString(),
      entrypoint: 'claude-desktop',
      version: '2.1.345',
      status: 'idle',
      statusUpdatedAt: startedAt,
      startedAt,
    })
  );
};

const observed: Record<string, unknown> = { baseline };
try {
  daemon = spawn(
    process.execPath,
    ['run', 'packages/cli/main.ts', '--port', String(port), '--host', '127.0.0.1', '--db-path', dbPath],
    { detached: true, stdio: 'inherit' }
  );
  const deadline = Date.now() + 120_000;
  while (!(await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false))) {
    assert(daemon.exitCode === null && Date.now() < deadline, 'daemon became ready');
    await Bun.sleep(200);
  }
  const askedAt = Date.now();
  const lastLine = askedAt + 1000;
  const row = (type: string, at: number, message: object) =>
    `${JSON.stringify({ type, uuid: crypto.randomUUID(), timestamp: new Date(at).toISOString(), entrypoint: 'claude-desktop', message })}\n`;
  const asked = row('user', askedAt, { role: 'user', content: 'Build it' });
  const tool = row('assistant', lastLine, {
    role: 'assistant',
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }],
  });
  for (const name of workers)
    writeFileSync(
      transcript(name),
      asked +
        (name === 'finished'
          ? row('assistant', lastLine, { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] })
          : tool) +
        (name === 'interrupted'
          ? row('user', lastLine + 1000, { role: 'user', content: '[Request interrupted by user]' })
          : '')
    );
  holdSession('restarted', lastLine + 5000);
  holdSession('same', askedAt - 5000);
  observed.status = Object.fromEntries(
    await Promise.all(
      workers.map(async (name) => {
        const reply = await rpc('work.status', { ref: ref(name) });
        assert(reply.ok === true, JSON.stringify(reply));
        return [name, { status: reply.value.status, turnCutAt: reply.value.turnCutAt ?? null }];
      })
    )
  );
  const cut = (name: Worker) => (observed.status as Record<Worker, { turnCutAt: number | null }>)[name].turnCutAt;
  const expectedCut = baseline ? [] : ['gone', 'restarted', 'held'];
  for (const name of workers)
    assert.equal(cut(name), expectedCut.includes(name) ? lastLine : null, `${name} turnCutAt`);
  const expected = Object.fromEntries(workers.map((name) => [name, !baseline && name === 'gone' ? 1 : 0]));
  if (!baseline) await until(() => continued().gone === 1, 'the cut worker is continued');
  await refreshes(3);
  if (baseline) await Bun.sleep(30_000);
  observed.continued = continued();
  assert.deepEqual(observed.continued, expected);
  observed.verified = true;
} finally {
  for (const holder of holders) holder.kill('SIGKILL');
  if (daemon) {
    daemon.kill('SIGTERM');
    await Bun.sleep(2000);
    try {
      process.kill(-daemon.pid!, 'SIGKILL');
    } catch {}
  }
  observed.received = Object.fromEntries(workers.map((name) => [name, received(name)]));
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
}
process.exit(0);
