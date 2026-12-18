import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NEO_ATTENTION_KINDS } from '../../../packages/daemon/src/lib/neo/attention/decide.ts';
import {
  type HeldNeoAttention,
  planNeoRound,
} from '../../../packages/daemon/src/lib/neo/attention/round-plan.ts';

const run = process.argv[2];
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

const since = Date.UTC(2026, 11, 7, 16);
const now = since + 4 * 3_600_000;
const subject = { type: 'todo', id: 'release' };
const held = (id: string, level: HeldNeoAttention['level'], text: string): HeldNeoAttention => ({
  id,
  version: { jobId: id, payloadHash: 'synthetic' },
  heldAt: now,
  since,
  subject,
  level,
  kind: 'worker.question',
  text,
  covered: false,
});
const rows = [
  held('qa', 1, 'Who should approve the release?'),
  held('destination', 1, 'Where should the release be published?'),
  held('progress', 2, 'The build is ready.'),
  { ...held('card', 1, 'The card already asks about signing.'), covered: true },
  held('escalation', 3, 'The worker is idle.'),
  held('settings', 4, 'The release preference changed.'),
];
const waiting = {
  kind: 'todo.stalled',
  subject: { type: 'todo', id: 'documentation' },
  since,
  text: 'Documentation is stalled.',
  covered: false,
  ladder: NEO_ATTENTION_KINDS.find(({ id }) => id === 'todo.stalled')?.ladder,
};
const history = [
  { kind: waiting.kind, subject: waiting.subject, since, toldAt: since, times: 1 },
];
const trigger = { busy: true, settled: false };
const plan = planNeoRound(rows, [waiting], history, trigger, now);
const replay = planNeoRound([...rows].reverse(), [waiting], history, trigger, now + 1);
assert(plan.message);
assert.deepEqual(replay.message, plan.message);
assert.match(
  plan.message.text,
  /P1[\s\S]*Where should the release be published\?[\s\S]*Who should approve the release\?[\s\S]*P2[\s\S]*The build is ready\.[\s\S]*P3[\s\S]*Documentation is stalled\. \(told 1 time before this round; since 2026-12-07T16:00:00\.000Z\)[\s\S]*P4[\s\S]*The release preference changed\./
);
assert.doesNotMatch(plan.message.text, /card already asks|worker is idle/);
assert.deepEqual(plan.consume.map(({ id }) => id).sort(), [
  'card', 'destination', 'progress', 'qa', 'settings',
]);
assert.equal(plan.told.length, 1);
assert.equal(plan.told[0].times, 2);
const pending = rows.filter(({ id }) => !plan.consume.some((row) => row.id === id));
const next = planNeoRound(pending, [waiting], plan.told, { ...trigger, settled: true }, now + 10 * 60_000);
assert(next.message?.text.includes('The worker is idle.'));
assert.notEqual(next.message?.uuid, plan.message.uuid);
assert.deepEqual(next.told, []);
assert.equal(next.consume.length, 1);

mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'evidence/neo-attention-round-plan.json'), JSON.stringify({
  plan, replay: replay.message, next,
}, null, 2));
console.log(JSON.stringify({ messages: 2, firstConsumed: 5, firstTold: 1, nextConsumed: 1, nextTold: 0 }));
