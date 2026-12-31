import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const clientCount = 8;
export function prepareDbWorkerReplay(run: string): void {
  const home = join(run, 'home/.codex');
  mkdirSync(home, { recursive: true });
  const db = new Database(join(home, 'state_5.sqlite'));
  db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT,
    cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
    CREATE TABLE projects (id TEXT, name TEXT);
    CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
  const insert = db.prepare("INSERT INTO threads VALUES (?,?,'','',?,'desktop',0,1000,?)");
  const output = JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call_output', output: 'synthetic output '.repeat(512) },
  }) + '\n';
  for (let i = 0; i < clientCount + 2; i++) {
    const id = 'db-replay-' + i;
    const path = join(home, id + '.jsonl');
    const end = JSON.stringify({
      type: 'event_msg',
      timestamp: new Date().toISOString(),
      payload: { type: 'task_complete', turn_id: id, last_agent_message: id },
    });
    writeFileSync(path, output.repeat(Math.ceil(2 * 1024 * 1024 / output.length)) + end + '\n');
    insert.run(id, id, join(run, 'workspace'), path);
  }
  db.close();
}

export async function replayDbWorkerMemory(run: string, port: number, pid: number): Promise<void> {
  assert.equal(process.platform, 'darwin');
  const hub = new MessageHub({ defaultSessionId: 'global', timeout: 15000 });
  const ws = new WebSocketClientTransport({
    url: 'ws://127.0.0.1:' + port + '/ws',
    autoReconnect: false,
    createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(ws);
  const start = performance.now();
  const requests: Record<string, number[]> = {};
  const samples: { phase: string; timeMs: number; footprintMiB: number }[] = [];
  let batches = 0;
  async function sample(phase: string) {
    const measure = Bun.spawn(['/usr/bin/footprint', '-p', String(pid), '--noCategories'], {
      stdout: 'pipe',
      stderr: 'inherit',
    });
    const output = await new Response(measure.stdout).text();
    assert.equal(await measure.exited, 0);
    const match = output.match(/Footprint:\s+([\d.]+) (MB|KB)/);
    assert(match, output);
    const footprintMiB = Number(match[1]) / (match[2] === 'KB' ? 1024 : 1);
    const row = { phase, timeMs: Math.round(performance.now() - start), footprintMiB };
    samples.push(row);
    console.log(JSON.stringify(row));
  }
  async function request<T>(key: string, method: string, input: object): Promise<T> {
    const before = performance.now();
    const value = await hub.request<T>(method, input);
    (requests[key] ??= []).push(performance.now() - before);
    return value;
  }

  try {
    await ws.initialize();
    await Bun.sleep(20000);
    await sample('idle-before');
    const sessions: string[] = [];
    const config = { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' };
    for (let i = 0; i < clientCount; i++) {
      const { sessionId } = await request<{ sessionId: string }>('create', 'session.create', {
        title: 'Replay ' + i, workspacePath: join(run, 'workspace'), config,
      });
      assert.equal(typeof sessionId, 'string');
      sessions.push(sessionId);
    }
    const expectedBody = 'Synthetic stored transcript proof';
    const messageId = crypto.randomUUID();
    const body = JSON.stringify({
      type: 'assistant', uuid: messageId, session_id: sessions[0],
      message: { role: 'assistant', content: [{ type: 'text', text: expectedBody }] },
    });
    const fixtureDb = new Database(join(run, 'data/daemon.db'));
    try {
      fixtureDb.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
      fixtureDb.transaction(() => {
        const row = fixtureDb.prepare(
          "INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,timestamp,sdk_uuid) VALUES (?,?,'assistant',?,?,?)"
        ).run(messageId, sessions[0], body, new Date().toISOString(), messageId);
        fixtureDb.prepare('INSERT INTO sdk_message_bodies(seq,sdk_message) VALUES (?,?)')
          .run(row.lastInsertRowid, body);
      })();
    } finally {
      fixtureDb.close();
    }
    const durationMs = Number(process.env.VERIFY_DB_REPLAY_SECONDS ?? 180) * 1000;
    assert(Number.isFinite(durationMs) && durationMs > 0);
    const activeUntil = performance.now() + durationMs;
    do {
      const batch = ++batches;
      const activity = Promise.all([
        ...sessions.map(async (sessionId, i) => {
          await request('update', 'session.update', {sessionId, metadata: {inputDraft: 'Draft ' + batch + '/' + i}});
          const response = await request<{ sdkMessages: unknown[] }>(
            'page', 'message.sdkMessages', {sessionId, limit: 20}
          );
          assert(Array.isArray(response.sdkMessages));
        }),
        ...sessions.map(async (_, i) => {
          const status = await request<{
            ok: boolean; value?: { turnEnds?: { message: string }[] }
          }>('status', 'operation.invoke', {
            name: 'work.status', input: {ref: {adapter:'codex-desktop',id: 'db-replay-' + i}},
          });
          assert(status.ok);
          assert.equal(status.value?.turnEnds?.at(-1)?.message, 'db-replay-' + i);
        }),
        request<{ sessions: { id: string }[] }>('list', 'session.list', {}).then(({sessions: listed}) =>
          assert(sessions.every((id) => listed.some((session) => session.id === id)))
        ),
      ]);
      await Promise.all([activity, sample('busy-' + batch)]);
      await sample('after-' + batch);
      if (performance.now() < activeUntil)
        await Bun.sleep(Math.min(4000, Math.max(0, activeUntil - performance.now())));
    } while (performance.now() < activeUntil);
    await Bun.sleep(15000);
    await sample('quiet-15s');
    await Bun.sleep(50000);
    await sample('quiet-65s');
    assert.equal((await hub.request<{status:string}>('system.health', {})).status, 'ok');
    for (const key of ['inboxAfterIdle', 'inboxWarm']) {
      const inbox = await request<{ok: boolean}>(key, 'operation.invoke', {
        name: 'neo.snapshot', input: {},
      });
      assert.equal(inbox.ok, true);
    }
    await Bun.sleep(65000);
    await sample('quiet-after-inbox');
    for (const key of ['pageAfterIdle', 'pageWarm']) {
      const page = await request<{ sdkMessages: unknown[] }>(key, 'message.sdkMessages', {
        sessionId: sessions[0], limit: 20,
      });
      assert(JSON.stringify(page.sdkMessages).includes(expectedBody));
    }
    for (const [index, key] of ['desktopAfterIdle', 'desktopWarm'].entries()) {
      const id = 'db-replay-' + (clientCount + index);
      const status = await request<{
        ok: boolean; value?: { turnEnds?: { message: string }[] };
      }>(key, 'operation.invoke', {name: 'work.status', input: {ref: {adapter: 'codex-desktop', id}}});
      assert(status.ok);
      assert.equal(status.value?.turnEnds?.at(-1)?.message, id);
    }
    const data = { batches, requests, samples };
    writeFileSync(join(run, 'evidence/db-worker-memory.json'), JSON.stringify(data, null, 2));
    console.log(JSON.stringify({ batches, counts: Object.fromEntries(Object.entries(requests).map(
      ([key, values]) => [key, values.length]
    )), health: 'ok' }));
  } finally {
    await ws.close();
  }
}
