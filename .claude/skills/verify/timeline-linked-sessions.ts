import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import {
  seedTimelineProjections,
  timelineConversationId as conversationId,
  timelineId,
  timelinePublication,
  timelineTime,
} from '../../../packages/daemon/tests/unit/4-space-storage/storage/neo-timeline-projection-fixture.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const mixed = process.argv.includes('--mixed');
const linked = mixed ? 38 : 9;
const readers = 3;
const rounds = 5;
const desktopSessions = 1_900;
const threads = 5_400;
const codexFolders = 1_900;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

writeFileSync(join(run, 'bin/claude'), '#!/bin/sh\necho "[]"\n');
chmodSync(join(run, 'bin/claude'), 0o755);
const desktop = join(
  run,
  'home/Library/Application Support/Claude/claude-code-sessions/account/scope'
);
mkdirSync(desktop, { recursive: true });
for (let n = 0; n < desktopSessions; n++)
  writeFileSync(
    join(desktop, `local_${n}.json`),
    JSON.stringify({
      sessionId: `local_${n}`,
      cliSessionId: `desktop-${n}`,
      cwd: `/synthetic/work/place-${n % 95}`,
      title: `Desktop session ${n}`,
      isArchived: n >= 20,
      lastActivityAt: 1_000 + n,
    })
  );
const codexHome = join(run, 'home/.codex');
mkdirSync(codexHome, { recursive: true });
const external = new Database(join(codexHome, 'state_5.sqlite'));
external.exec(
  'CREATE TABLE projects(id TEXT,name TEXT,updated_at_ms INTEGER); CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT); CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,first_user_message TEXT,cwd TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER,rollout_path TEXT,git_branch TEXT)'
);
external.transaction(() => {
  const insert = external.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (let n = 0; n < threads; n++)
    insert.run(
      `thread-${n}`,
      `Synthetic thread ${n}`,
      '',
      '',
      join(codexHome, 'worktrees', `w${n % codexFolders}`, 'repo'),
      'vscode',
      n < 1_560 ? 0 : 1,
      100_000 + n,
      '',
      null
    );
})();
external.close();

const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
await app.jobProcessor.stop();
const db = app.db.getDatabase();
db.run('INSERT OR REPLACE INTO neo_conversation VALUES (1, ?, 0)', conversationId);
seedTimelineProjections(db);
const session = (n: number) =>
  !mixed || n % 3 === 0
    ? `local_${n * 31 + 3}`
    : `${n % 3 === 1 ? 'codex-desktop:' : ''}thread-${1100 + n}`;
for (let n = 0; n < linked; n++)
  db.run(
    'INSERT INTO neo_publications VALUES (?, ?, ?, ?, ?)',
    20 + n,
    conversationId,
    timelineId(20 + n),
    JSON.stringify({ ...timelinePublication(20 + n), session: session(n) }),
    timelineTime(20 + n)
  );
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
async function verify() {
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const read = () =>
    hub.request<NeoConversationTimelinePage>('operation.invoke', {
      name: 'neo.conversation.timeline.read',
      input: { conversationId, direction: 'older', limit: 50 },
    });
  if (mixed) {
    const registry = app.sessionManager.getOperationRegistry();
    let rejected = 0;
    app.sessionManager.getOperationRegistry = () => ({
      entries: registry.entries,
      get(name) {
        const operation = registry.get(name);
        if (!operation || name !== 'work.find') return operation;
        return {
          ...operation,
          async execute(input, caller) {
            const result = await operation.execute(input, caller);
            if (JSON.stringify(result).includes('SDK reader queue full')) rejected++;
            return result;
          },
        };
      },
    });
    for (let round = 0; round < 3; round++) {
      const started = performance.now();
      const page = await read();
      const elapsedMs = Math.round(performance.now() - started);
      const sources = page.rows.flatMap((row) =>
        row.kind === 'publication' && row.publication.session
          ? [row.publication.sessionSource]
          : []
      );
      console.log(JSON.stringify({ elapsedMs, resolved: sources.filter(Boolean).length, rejected }));
      assert.equal(rejected, 0);
      assert.equal(sources.length, linked);
      for (const [n, source] of sources.entries()) {
        assert.equal(source?.id, session(n).split(':').at(-1));
        assert.equal(source?.adapter, n % 3 === 0 ? 'claude-desktop' : 'codex-desktop');
        if (n % 3 !== 0) assert.equal(source?.link, `codex://threads/thread-${1100 + n}`);
      }
    }
    return;
  }
  if (process.argv.includes('--timings')) {
    const warnings: Record<string, unknown>[] = [];
    const off = subscribeToStructuredLogs((event) => {
      if (event.message === 'neo.conversation.timeline.read slow') warnings.push(event.metadata);
    });
    const fast = await read();
    assert.equal(warnings.length, 0);
    const manager = app.sessionManager;
    const registry = manager.getOperationRegistry();
    manager.getOperationRegistry = () => ({
      entries: registry.entries,
      get(name) {
        const operation = registry.get(name);
        if (!operation || name !== 'work.status') return operation;
        return {
          ...operation,
          async execute(input, caller) {
            if ((input as { ref: { id: string } }).ref.id === session(0))
              await new Promise((resolve) => setTimeout(resolve, 1100));
            return operation.execute(input, caller);
          },
        };
      },
    });
    const slow = await read();
    off();
    assert.deepEqual(slow, fast);
    assert.equal(warnings.length, 1);
    const warning = warnings[0];
    assert(Number(warning.elapsedMs) > 1000);
    assert(Array.isArray(warning.lookups));
    const [{ maxMs }] = warning.lookups;
    assert(maxMs >= 1000);
    assert.deepEqual(warning.lookups, [
      { adapter: 'claude-desktop', operation: 'work.status', count: linked, maxMs },
    ]);
    assert.doesNotMatch(JSON.stringify(warning), /local_|Desktop session|synthetic/i);
    console.log(JSON.stringify(warning));
    manager.getOperationRegistry = () => registry;
  }
  await read();
  const cpu: number[] = [];
  const elapsed: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const before = process.threadCpuUsage();
    const started = performance.now();
    const pages = await Promise.all(Array.from({ length: readers }, read));
    elapsed.push(Math.round(performance.now() - started));
    const used = process.threadCpuUsage(before);
    cpu.push(Math.round((used.user + used.system) / 1000));
    for (const page of pages) {
      const sources = page.rows.flatMap((row) =>
        row.kind === 'publication' && row.publication.session
          ? [[row.publication.session, row.publication.sessionSource?.adapter]]
          : []
      );
      assert.deepEqual(
        sources,
        Array.from({ length: linked }, (_, n) => [session(n), 'claude-desktop'])
      );
    }
  }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(rounds / 2)];
  console.log(JSON.stringify({ readers, linked, mainThreadCpuMs: cpu, elapsedMs: elapsed }));
  assert.ok(
    median(cpu) < 40,
    `${readers} timeline reads used ${median(cpu)} ms of the main thread`
  );
  assert.ok(median(elapsed) < 60, `${readers} timeline reads took ${median(elapsed)} ms`);
}

try {
  await verify();
} finally {
  await transport.close();
  await app.cleanup();
}
