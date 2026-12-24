import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { SessionScheduler } from '../../../packages/daemon/src/lib/scheduler/session-schedules.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';
import type { SessionScheduleCadence } from '../../../packages/daemon/src/storage/repositories/session-schedule-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn(['bun', '.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, stdout: 'pipe', stderr: 'inherit',
  });
  const response = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!response.reply.error, JSON.stringify(response));
  return response.reply;
}
const root = (await rpc('neo.open', {})).sessionId;
const worker = (await rpc('rpc:session.create', { workspacePath: '/tmp', title: 'Schedule worker', config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off' } })).sessionId;
mkdirSync(`${run}/workspace`, { recursive: true });
const space = await rpc('rpc:space.create', { name: 'Schedule scope', workspacePath: `${run}/workspace`, seedAgentTemplateKeys: [] });
assert(space.id, JSON.stringify(space));
writeFileSync(`${run}/evidence/schedule-web-space.json`, JSON.stringify({ spaceId: space.id, worker }, null, 2));
const surfaces: { name: string; sessionId: string; title: string; scheduleId: string; reminderId: string }[] = [];
let daemonScheduleId = '';
const db = new Database(`${run}/data/daemon.db`);
try {
  db.exec('PRAGMA busy_timeout=5000');
  const scheduler = new SessionScheduler(db, new JobQueueRepository(db));
  const seed = (target: { adapter: string; id: string; daemon?: string }, cadence: SessionScheduleCadence, note: string) =>
    scheduler.create({ target, sourceKind: 'reminder', sourceId: crypto.randomUUID(), note, cadence, createdBySession: null }).id;
  const hourly = { kind: 'every', everyMs: 3600000 } as const;
  for (const [name, sessionId, title] of [['neo', root, 'Ship root guide'], ['session', worker, 'Publish worker notes']]) {
    const target = { adapter: 'hyperneo', id: sessionId };
    surfaces.push({ name, sessionId, title, scheduleId: seed(target, hourly, title), reminderId: seed(target, { kind: 'cron', cron: '0 9 * * *', timezone: 'UTC' }, `Daily ${name} reminder`) });
  }
  daemonScheduleId = seed({ adapter: 'hyperneo', id: worker, daemon: 'synthetic-schedule-daemon' }, hourly, 'Daemon-qualified reminder');
  for (const surface of surfaces) db.prepare(`UPDATE session_schedules SET last_run_at = ?, last_outcome = 'skipped_busy', last_skip_reason = 'busy', due_count = ? WHERE id = ?`).run(Date.now() - 60000, surface.name === 'neo' ? 6 : 2, surface.scheduleId);
} finally { db.close(); }
for (const { reminderId } of surfaces) assert((await rpc('schedule.session.pause', { scheduleId: reminderId })).ok);
writeFileSync(`${run}/evidence/schedule-web-daemon.json`, JSON.stringify({ daemonScheduleId }));
writeFileSync(`${run}/evidence/schedule-web-seed.json`, JSON.stringify(surfaces, null, 2));
console.log(`Seeded synthetic schedule facts (last outcomes are fixtures, not real deliveries). ${run}/evidence/schedule-web-seed.json`);
