import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createCursorDiscovery } from '../../../packages/daemon/src/lib/drivers/cursor-discovery.ts';
import { readCursorStore } from '../../../packages/daemon/src/storage/cursor-cli-store-read.ts';

const [flag, id, evidence] = process.argv.slice(2);
assert.equal(flag, '--attended', 'This check reads a real Cursor CLI session; pass --attended.');
assert(id && evidence?.startsWith('/'), 'Usage: --attended SESSION_ID /absolute/evidence');
const adapter = createCursorDiscovery('cursor-agent', homedir(), 'live', undefined, async (read) => readCursorStore(read));
try {
  assert(adapter.capabilities.includes('turns'));
  const ref = { adapter: 'cursor-cli', id };
  const all = await adapter.turns!(ref, undefined, 100);
  assert(all.ok, JSON.stringify(all));
  const turns = all.value.turns;
  for (const turn of turns) assert(turn.startedAt > 0 && turn.endedAt >= turn.startedAt && turn.ended === 'done', JSON.stringify(turn));
  const paged: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await adapter.turns!(ref, cursor, 1);
    assert(page.ok, JSON.stringify(page));
    if (!page.value.turns.length) break;
    paged.push(page.value.turns[0].id);
    cursor = page.value.turns[0].cursor;
  }
  assert.deepEqual(paged, turns.map((turn) => turn.id));
  const proof = {
    passed: true,
    id,
    turns: turns.map(({ id, startedAt, endedAt, urls }) => ({ id, startedAt: new Date(startedAt).toISOString(), endedAt: new Date(endedAt).toISOString(), urls: urls.length })),
    pagedOneAtATime: paged.length,
  };
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, `cursor-cli-turns-live-${id}.json`), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
} finally {
  await adapter.close();
}
