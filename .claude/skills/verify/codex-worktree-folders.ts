import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { EventLoopActivity } from '../../../packages/daemon/src/lib/event-loop-activity.ts';
import type { PlaceGroup } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const lookups = 8;
const worktrees = 8_000;
const threads = 24_000;
const projects = 8;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

const codexHome = join(run, 'home/.codex');
const project = (n: number) => join(run, `projects/p${n % projects}`);
const worktree = (n: number) => join(codexHome, 'worktrees', `w${n}`, 'repo');
mkdirSync(codexHome, { recursive: true });
const external = new Database(join(codexHome, 'state_5.sqlite'));
external.exec(
  'CREATE TABLE projects(id TEXT,name TEXT,updated_at_ms INTEGER); CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT); CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,first_user_message TEXT,cwd TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER,rollout_path TEXT,git_branch TEXT)'
);
external.transaction(() => {
  for (let n = 0; n < projects; n++) {
    external.prepare('INSERT INTO projects VALUES (?,?,?)').run(`p${n}`, `Project ${n}`, n);
    external.prepare('INSERT INTO project_roots VALUES (?,0,?)').run(`p${n}`, project(n));
  }
  const insert = external.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (let n = 0; n < threads; n++)
    insert.run(
      `thread-${String(n).padStart(6, '0')}`,
      `Synthetic thread ${n}`,
      '',
      '',
      worktree(n % worktrees),
      'vscode',
      n < 40 ? 0 : 1,
      100_000 + n,
      '',
      null
    );
})();
external.close();
for (let n = 0; n < worktrees; n += 10) {
  mkdirSync(worktree(n), { recursive: true });
  writeFileSync(join(worktree(n), '.git'), `gitdir: ${project(n)}/.git/worktrees/w${n}\n`);
}

const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
await app.jobProcessor.stop();
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) =>
    createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const find = (n: number) =>
    hub.request<{ places: PlaceGroup[]; unreachable: unknown[] }>('operation.invoke', {
      name: 'work.find',
      input: {
        adapters: ['codex-desktop'],
        idPrefix: `thread-${String(n).padStart(6, '0')}`,
        includeClosed: true,
        localOnly: true,
        limit: 5,
      },
    });
  const activity = new EventLoopActivity();
  let last = performance.now();
  let worstBlockMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worstBlockMs = Math.max(worstBlockMs, now - last - 5);
    last = now;
  }, 5);
  await new Promise((done) => setTimeout(done, 500));
  worstBlockMs = 0;
  const deactivate = activity.activate();
  activity.record('verify:before_lookups');
  const cpu = process.threadCpuUsage();
  const started = performance.now();
  const found = await Promise.all(Array.from({ length: lookups }, (_, n) => find(n)));
  const elapsedMs = Math.round(performance.now() - started);
  const used = process.threadCpuUsage(cpu);
  const recorded = activity.drain();
  deactivate();
  await new Promise((done) => setTimeout(done, 20));
  clearInterval(timer);
  const places = found.map((result) => result.places.map((place) => place.place.folder));
  console.log(
    JSON.stringify({
      lookups,
      worktrees,
      worstBlockMs: Math.round(worstBlockMs),
      mainThreadCpuMs: Math.round((used.user + used.system) / 1000),
      elapsedMs,
      retainedActivities: recorded.entries.length,
      droppedActivities: recorded.dropped,
    })
  );
  for (const [n, result] of found.entries()) {
    assert.deepEqual(result.unreachable, []);
    assert.deepEqual(places[n], [n % 10 === 0 ? project(n) : worktree(n)]);
    assert.equal(result.places[0].work[0].title, `Synthetic thread ${n}`);
  }
  assert.equal(recorded.dropped, 0, 'worktree lookups pushed other activity out of the lag log');
  assert.ok(recorded.entries.some((entry) => entry.name === 'verify:before_lookups'));
  assert.ok(worstBlockMs < 250, `the event loop blocked for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
