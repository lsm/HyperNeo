import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import type { SessionScheduleListResult } from '../../../packages/shared/src/types/session-schedule.ts';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
async function rpc<T = Record<string, unknown>>(name: string, input: unknown): Promise<T> {
  const child = Bun.spawn(['bun', '.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, stdout: 'pipe', stderr: 'inherit',
  });
  const response = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!response.reply.error, JSON.stringify(response));
  return response.reply;
}
const root = (await rpc('neo.open', {})).sessionId;
const target = { adapter: 'hyperneo', id: root };
const cadence = { kind: 'every', everyMs: 3_600_000 };
const created = await rpc<{ ok: boolean; schedule: { id: string; sourceId: string } }>('schedule.session.create', {
  target, cadence, note: 'Ship the guide', nudgeEvery: 4,
});
assert(created.ok, JSON.stringify(created));
const sourceId = created.schedule.sourceId;
const list = async () => {
  const result = await rpc<SessionScheduleListResult>('schedule.session.list', { target });
  assert(result.ok, JSON.stringify(result));
  return result.schedules;
};
const first = await list();
const row = first.find((schedule) => schedule.sourceId === sourceId)!;
assert.equal(row.sourceLabel, 'Ship the guide');
assert.deepEqual(row.target, target);
assert.deepEqual(row.cadence, cadence);
assert.equal(row.nudgeEvery - row.dueCount, 4);
assert.equal(row.lastOutcome, null);
assert.equal(row.lastSkipReason, null);
assert(row.nextRunAt! > Date.now());
const renamed = await list();
assert.deepEqual(renamed, first);
const worker = (await rpc('rpc:session.create', { workspacePath: '/tmp', title: 'Other target', config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off' } })).sessionId;
const otherTarget = { adapter: 'hyperneo', id: worker };
assert((await rpc('schedule.session.create', { target: otherTarget, cadence, note: 'Check the release.' })).ok);
const other = await rpc<SessionScheduleListResult>('schedule.session.list', { target: otherTarget });
assert(other.ok && other.schedules.length === 1);
assert.equal(other.schedules[0].sourceLabel, 'Check the release.');
assert.deepEqual(await list(), renamed);
assert((await rpc('schedule.session.pause', { scheduleId: row.id })).ok);
const paused = await list();
assert.equal(paused.find((schedule) => schedule.id === row.id)?.status, 'paused');
assert((await rpc('schedule.session.resume', { scheduleId: row.id })).ok);
const resumed = await list();
assert.equal(resumed.find((schedule) => schedule.id === row.id)?.status, 'active');
writeFileSync(`${run}/evidence/schedule-labels.json`, JSON.stringify({ first, renamed, other, paused, resumed }, null, 2));
console.log(`PASS: reminder labels, target scoping, schedule facts, pause/resume and repeated reads. ${run}/evidence/schedule-labels.json`);

