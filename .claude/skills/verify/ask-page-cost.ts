import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const report: Record<string, { replyMs: number; blockedMs: number; mainThreadReads: string[]; hash: string }> = {};
let socket: WebSocket | undefined;
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const ws = (socket = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { authorization: `Bearer ${await readLocalCredential()}` } } as never));
  await new Promise<void>((done, fail) => { ws.onopen = () => done(); ws.onerror = () => fail(new Error('RPC connect failed')); });
  const invoke = (name: string, input: unknown) => new Promise<Record<string, unknown>>((done, fail) => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => fail(new Error('Request timeout')), 10_000);
    ws.onmessage = (event) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timeout);
      if (reply.error) fail(new Error(JSON.stringify(reply.error)));
      else done(reply.data);
    };
    ws.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const db = app.db.getDatabase();
  const prepare = db.prepare.bind(db);
  let mainThreadReads: string[] = [];
  db.prepare = ((sql: string, ...rest: []) => {
    if (/\bneo_(conversation_asks|conversation_ask_images|publications)\b/.test(sql)) mainThreadReads.push(sql.replace(/\s+/g, ' ').slice(0, 120));
    return prepare(sql, ...rest);
  }) as typeof db.prepare;
  const measure = async (label: string, name: string, input: unknown) => {
    mainThreadReads = [];
    let last = performance.now(), blockedMs = 0;
    const tick = setInterval(() => { const now = performance.now(); blockedMs = Math.max(blockedMs, now - last); last = now; }, 2);
    const started = performance.now();
    const result = await invoke(name, input);
    const replyMs = performance.now() - started;
    await Bun.sleep(5);
    clearInterval(tick);
    report[label] = { replyMs: Math.round(replyMs), blockedMs: Math.round(blockedMs), mainThreadReads, hash: Bun.hash(JSON.stringify(result)).toString(16) };
    return result;
  };
  const row = db.prepare('SELECT id FROM neo_conversation').get() as { id: string } | null;
  const conversationId = row?.id ?? '10000000-0000-4000-8000-000000000001';
  if (!row) new NeoRepository(db).reserveBinding({ sessionId: `neo:${conversationId}`, kind: 'neo', projectId: null });
  const asks = new NeoConversationAskRepository(db);
  const photo = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452000004b0000003200806000000', 'hex'), Buffer.alloc(1_500_000, 7)]).toString('base64');
  let sequence = 0;
  for (let i = 1; i <= 50; i++) {
    const requestId = `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const stored = asks.append({ conversationId, requestId, askOrigin: { sessionId: `neo:${conversationId}`, messageId: requestId }, content: [{ type: 'text', text: `Photo ${i}` }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: photo } }] });
    assert(stored.accepted);
    sequence = stored.ask.sequence;
    db.prepare('UPDATE neo_conversation_asks SET created_at = ? WHERE sequence = ?').run('2026-01-01T00:00:00.000Z', sequence);
    asks.recordImages(conversationId, requestId, [{ index: 1, width: 1200, height: 800, thumbnail: { mediaType: 'image/jpeg', data: photo.slice(0, 20_000) } }]);
  }
  const page = { conversationId, limit: 50, imageRefs: true };
  await invoke('neo.conversation.asks.read', { ...page, limit: 1 });
  const opened = await measure('open chat page', 'neo.conversation.asks.read', page);
  assert.equal((opened.items as unknown[])?.length, 50, JSON.stringify(opened).slice(0, 300));
  const image = await measure('open one photo', 'neo.conversation.image.read', { conversationId, imageId: `${sequence}:1` });
  assert.equal(image.data, photo);
  console.log(JSON.stringify(report));
  assert.deepEqual(Object.entries(report).filter(([, { mainThreadReads }]) => mainThreadReads.length).map(([label]) => label), [], 'chat history was read on the main thread');
  console.log('PASS: no chat history was read on the main thread');
} finally {
  socket?.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/ask-page-cost.json'), JSON.stringify(report, null, 2));
}
