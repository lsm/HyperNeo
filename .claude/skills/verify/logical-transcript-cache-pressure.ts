import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const visits = 72;
const turns = 8;
const steps = 32;
const sessionId = (index: number) => 'synthetic-transcript-' + index;
const epoch = Date.parse('2026-03-01T12:00:00.000Z');

function seedTranscripts(run: string): void {
  const db = new Database(join(run, 'data/daemon.db'));
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const session = db.prepare(`INSERT INTO sessions
      (id,title,type,status,workspace_path,created_at,last_active_at,config,metadata)
      VALUES (?,?,'general','active',?,?,?,?,'{}')`);
    const message = db.prepare(`INSERT INTO sdk_messages
      (id,session_id,message_type,sdk_message,timestamp,sdk_uuid,send_status,origin,user_status_eligible,
       is_renderable,tool_result_only,is_terminal,message_subtype,consumed_seq)
      VALUES (?,?,?,?,?,?, 'consumed',?,?,?,?,?,?,0)`);
    const body = db.prepare('INSERT OR REPLACE INTO sdk_message_bodies(seq,sdk_message) VALUES (?,?)');
    let timestamp = epoch;
    const config = JSON.stringify({ provider: 'anthropic', model: 'sonnet', queryMode: 'manual' });
    function insert(id: string, row: string, kind: string, blocks: object[]) {
      const terminal = kind === 'result';
      const encoded = JSON.stringify({
        type: kind, uuid: row, session_id: id,
        ...(terminal ? { subtype: 'success', result: 'Synthetic done' } : { message: { role: kind, content: blocks } }),
      });
      const result = message.run(row, id, kind, encoded, new Date(timestamp++).toISOString(), row,
        kind === 'user' ? 'human' : null, Number(kind === 'user'), Number(kind === 'user'), 0,
        Number(terminal), terminal ? 'success' : null);
      body.run(result.lastInsertRowid, encoded);
    }
    db.transaction(() => {
      for (let i = 0; i < visits; i++) {
        const id = sessionId(i);
        const now = new Date(epoch).toISOString();
        session.run(id, id, join(run, 'workspace'), now, now, config);
        for (let t = 0; t < turns; t++) {
          const turn = id + '-turn-' + t;
          insert(id, turn + '-user', 'user', [{ type: 'text', text: 'Synthetic question ' + t }]);
          for (let s = 0; s < steps; s++) {
            const row = turn + '-step-' + s;
            const commands = [1, 2].map(tool => ({
              type: 'tool_use', id: row + '-tool-' + tool, name: 'Read',
              input: { command: (row + '-' + tool + ' ').padEnd(435, 's') },
            }));
            insert(id, row, 'assistant', s === steps - 1
              ? [...commands, { type: 'text', text: 'Synthetic answer ' + t }] : commands);
          }
          insert(id, turn + '-result', 'result', []);
        }
      }
    })();
  } finally {
    db.close();
  }
}

async function replayDbWorkerMemory(run: string, port: number): Promise<void> {
  const hub = new MessageHub({ defaultSessionId: 'global', timeout: 15_000 });
  const ws = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${port}/ws`, autoReconnect: false,
    createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(ws);
  const transitions: Record<string, number> = {};
  const records: { index: number; durationMs: number; fingerprint: string }[] = [];
  async function open(index: number, subscriptionId: string) {
    type TranscriptRow = { turn?: { tools: number; ended: boolean } };
    const pending = Promise.withResolvers<{ rows: TranscriptRow[] }>();
    const stop = hub.onEvent<{ subscriptionId: string; rows: TranscriptRow[] }>('liveQuery.snapshot', event => {
      if (event.subscriptionId === subscriptionId) pending.resolve(event);
    });
    const timer = setTimeout(() => pending.reject(new Error('Transcript snapshot missing')), 10000);
    try {
      const start = performance.now();
      const [snapshot] = await Promise.all([
        pending.promise,
        hub.request('liveQuery.subscribe', {
          queryName: 'messages.bySession.logical', params: [sessionId(index), 20], subscriptionId,
        }),
      ]);
      const durationMs = performance.now() - start;
      assert.equal(snapshot.rows.length, turns * 2);
      assert.deepEqual(snapshot.rows.flatMap(row => row.turn ? [row.turn.tools] : []), Array(turns).fill(steps * 2));
      const snapshotJson = JSON.stringify(snapshot.rows);
      assert(snapshotJson.includes('Synthetic question 0') && snapshotJson.includes('Synthetic answer 7'));
      const fingerprint = createHash('sha256').update(snapshotJson).digest('hex');
      await hub.request('liveQuery.unsubscribe', { subscriptionId });
      records.push({ index, durationMs, fingerprint });
    } finally {
      clearTimeout(timer);
      stop();
    }
  }
  const plan = [
    ...Array.from({ length: visits }, (_, index) => index),
    ...Array.from({ length: 12 }, (_, index) => visits - 1 - index),
  ];
  try {
    await ws.initialize();
    transitions.before = Date.now();
    await Bun.sleep(8000);
    transitions.visits = Date.now();
    for (const [turn, index] of plan.entries()) {
      await open(index, 'transcript-visit-' + turn);
      await Bun.sleep(180);
    }
    transitions.quiet = Date.now();
    await Bun.sleep(65000);
    transitions.reopen = Date.now();
    await open(visits - 1, 'transcript-reopen');
    transitions.settling = Date.now();
    await Bun.sleep(15000);
    transitions.end = Date.now();
    const health = await hub.request<{ health: string }>('operation.invoke', { name: 'system.build', input: {} });
    assert.equal(health.health, 'ok');
    writeFileSync(join(run, 'evidence/logical-transcript-cache.json'), JSON.stringify({
      visits, turns, steps, transitions, records,
    }, null, 2));
    const expected = records.slice(0, visits).map(row => row.fingerprint);
    for (const { index, fingerprint } of records.slice(visits))
      assert.equal(fingerprint, expected[index], 'Reopening changed the visible transcript');
    console.log(JSON.stringify({ visited: visits, reopened: 13, projectedSteps: visits * turns * steps, verified: true }));
  } finally { await ws.close(); }
}

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspaceRoot = join(run, 'workspace');
mkdirSync(workspaceRoot, { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
for (const tool of ['security', 'gh', 'open', 'ps'])
  writeFileSync(join(run, 'bin', tool), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const previousFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'object' && 'url' in input ? input.url : input);
  assert.equal(url.hostname, '127.0.0.1');
  return previousFetch(input, init);
}) as typeof fetch;

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  seedTranscripts(run);
  await replayDbWorkerMemory(run, app.server.port);
} finally {
  await app?.cleanup();
  globalThis.fetch = previousFetch;
}
