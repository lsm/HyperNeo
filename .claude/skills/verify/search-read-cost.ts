import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database as AppDatabase } from '../../../packages/daemon/src/storage/index.ts';
import { createReactiveDatabase } from '../../../packages/daemon/src/storage/reactive-database.ts';

const scattered = process.argv.includes('scattered');
const sparse = process.argv.includes('sparse');
const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
mkdirSync(join(run, 'evidence'), { recursive: true });
const path = join(run, 'search-reads.db');
const turns = 200_000, replies = 20_000, dimensions = 384, model = 'synthetic-model', start = 1_800_000_000_000;
const db = new AppDatabase(path, { messageSearchIndexFlushIntervalMs: 0 });
await db.initialize(createReactiveDatabase(db));
const raw = db.getDatabase();
const vector = (seed: number) =>
  Float32Array.from({ length: dimensions }, (_, i) => Math.sin(seed * 0.37 + i * (1 + (seed % 7))));
raw.transaction(() => {
  const session = raw.prepare(`INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata)
    VALUES (?, 'Synthetic', '/synthetic', 'now', 'now', 'active', '{}', '{}')`);
  for (let i = 0; i < 2000; i++) session.run(`session-${i}`);
  const content = raw.prepare(`INSERT INTO message_search_content (id, kind, source_id, message_id, session_id, message_type, title, body, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)`);
  const embedded = raw.prepare(`INSERT INTO message_search_vectors (content_id, model, dimensions, embedding, embedded_at)
    VALUES (?, '${model}', ${dimensions}, ?, 1)`);
  const embeddings = Array.from({ length: 500 }, (_, i) => Buffer.from(vector(i).buffer));
  for (let i = 1; i <= turns; i++) {
    const kind = i > turns - 50 ? 'claude' : (scattered ? (i - 1) % 4001 : sparse ? i > 50 : i % 2) ? 'codex' : 'message';
    content.run(i, kind, `turn-${i}`, `turn-${i}`, `session-${i % 2000}`, i % 2 ? 'user' : 'assistant', `${i} synthetic words `.repeat(90), start + i);
    if (i <= turns - 50) embedded.run(i, embeddings[i % 500]!);
  }
})();
raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');

const conversationId = '10000000-0000-4000-8000-000000000001';
const request = (i: number) => `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
raw.transaction(() => {
  const publish = raw.prepare(`INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at)
    VALUES (?, ?, ?, '2030-01-01T00:00:00.000Z')`);
  const text = 'synthetic reply '.repeat(250);
  for (let i = 0; i < replies; i++)
    publish.run(conversationId, `reply-${i}`, JSON.stringify({ text, replyTo: [request(i)] }));
})();
raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
const asked = Array.from({ length: 50 }, (_, i) => ({
  conversationId,
  requestId: request(replies - 1 - i),
  askOrigin: { sessionId: 'session-1', messageId: request(replies - 1 - i) },
}));

const timed = async <T>(name: string, read: () => Promise<T>) => {
  const began = performance.now();
  const value = await read();
  const ms = Math.round((performance.now() - began) * 10) / 10;
  const hash = Bun.hash(JSON.stringify(value)).toString(16);
  console.log(`${String(ms).padStart(8)} ms  ${name}  ${hash}`);
  return { name, ms, hash };
};
const limits: Record<string, number> = { 'first search': 250, 'repeat search': 250, countPendingTurns: 250, readPendingTurns: 250, search: 250, 'common terms': 250, 'one kind': 250, 'three families': 250, 'mixed terms': 250, 'message status': 250 };
const semantic = { model, vector: vector(42) };
const results = [];
try {
  if (process.argv.includes('cold')) {
    const search = () => Promise.all([
      db.searchWorkChatsAsync('synthetic words', 20, semantic, ['message', 'task']),
      db.searchWorkChatsAsync('synthetic words', 20, semantic, ['codex']),
      db.searchWorkChatsAsync('synthetic words', 20, semantic, ['claude']),
    ]);
    const first = await timed('first search', search);
    const repeat = await timed('repeat search', search);
    assert.equal(first.hash, repeat.hash);
    results.push(first, repeat);
  }
  await db.getNeoMessageStatusFactsAsync([]);
  await db.searchWorkChatsAsync('warm', 1);
  results.push(await timed('countPendingTurns', () => db.countPendingTurnsAsync(model, dimensions)));
  results.push(await timed('readPendingTurns', () => db.readPendingTurnsAsync(model, dimensions, 10)));
  results.push(await timed('message status', () => db.getNeoMessageStatusFactsAsync(asked)));
  results.push(await timed('search', () => db.searchWorkChatsAsync('zzz', 20, semantic)));
  results.push(await timed('three families', async () => {
    const groups = await Promise.all([
      db.searchWorkChatsAsync('synthetic words', 20, semantic, ['message', 'task']),
      db.searchWorkChatsAsync('synthetic words', 20, semantic, ['codex']),
      db.searchWorkChatsAsync('synthetic words', 20, semantic, ['claude']),
    ]);
    for (const [i, kind] of ['message', 'codex', 'claude'].entries()) {
      assert.equal(groups[i].length, 20);
      assert(groups[i].every(hit => hit.kind === kind && hit.snippets[0]?.match === 'exact'));
    }
    return groups;
  }));
  results.push(await timed('common terms', async () => {
    const hits = await db.searchWorkChatsAsync('synthetic words', 20, semantic);
    assert.equal(hits.length, 20);
    assert(hits.every(hit => hit.snippets.some(snippet => snippet.match === 'exact')));
    return hits;
  }));
  results.push(await timed('one kind', async () => {
    const hits = await db.searchWorkChatsAsync('synthetic words', 20, semantic, ['claude']);
    assert.equal(hits.length, 20);
    assert(hits.every(hit => hit.kind === 'claude' && hit.snippets[0]?.match === 'exact'));
    return hits;
  }));
  results.push(await timed('mixed terms', async () => {
    const hits = await db.searchWorkChatsAsync('synthetic 199999', 20);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].snippets[0].messageId, 'turn-199999');
    return hits;
  }));
  const searching = db.searchWorkChatsAsync('synthetic words', 20, semantic);
  const behind = timed('status read during a search', () => db.getNeoMessageStatusFactsAsync(asked));
  const first = await Promise.race([searching.then(() => 'search'), behind.then(() => 'status')]);
  results.push(await behind);
  await searching;
  console.log(`finished first: ${first}`);
  writeFileSync(join(run, 'evidence/search-read-cost.json'), JSON.stringify({ bytes: statSync(path).size, turns, first, results }, null, 2));
  assert.deepEqual(results.filter(({ name, ms }) => ms > (limits[name] ?? Infinity)).map(({ name }) => name), [], 'Reads over 250 ms');
  assert.equal(first, 'status', 'A status read waited for a search');
  console.log('PASS: search reads stay under 250 ms and a status read does not wait for a search');
} finally {
  await db.close();
}
