import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAntigravityAdapter } from '../../../packages/daemon/src/lib/drivers/antigravity-adapter.ts';
import { readAntigravitySteps } from '../../../packages/daemon/src/storage/antigravity-cli-steps-read.ts';

const [flag, id, evidence] = process.argv.slice(2);
assert.equal(flag, '--attended', 'This check reads a real Antigravity CLI conversation; pass --attended.');
assert(id && evidence?.startsWith('/'), 'Usage: --attended CONVERSATION_ID /absolute/evidence');
const adapter = createAntigravityAdapter('agy', 'live', undefined, undefined, async (read) => readAntigravitySteps(read));
try {
  assert(adapter.capabilities.includes('turns'));
  const ref = { adapter: 'antigravity-cli', id };
  const all = await adapter.turns!(ref, undefined, 100);
  assert(all.ok, JSON.stringify(all));
  const turns = all.value.turns;
  assert(turns.length > 0, 'The conversation has no finished turns.');
  for (const turn of turns) {
    assert(turn.startedAt > 0 && turn.endedAt >= turn.startedAt, JSON.stringify(turn));
    assert(['done', 'stopped'].includes(turn.ended));
  }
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
    turns: turns.map(({ id, ended, startedAt, endedAt, inputs, urls }) => ({ id, ended, startedAt: new Date(startedAt).toISOString(), endedAt: new Date(endedAt).toISOString(), inputs: inputs.length, urls: urls.length })),
    pagedOneAtATime: paged,
  };
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, 'antigravity-cli-turns-live.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
} finally {
  await adapter.close();
}
