#!/usr/bin/env bun
import { homedir, totalmem } from 'node:os';
import { join } from 'node:path';
import { readLiveClaudeSessions } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { planDesktopSlot } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { readClaudeDesktopRecordFiles } from '../../../packages/daemon/src/storage/claude-desktop-read.ts';
import { DbGateway } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { workStartedSessionReads } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const sessionsDir =
  process.argv[2] ??
  join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const dbPath = process.argv[3];
const cap = Number(process.argv[4] ?? Math.max(6, Math.floor(totalmem() / 3 / 1024 ** 3)));
const records = readClaudeDesktopRecordFiles(sessionsDir);
const live = await readLiveClaudeSessions((args, options) => Bun.spawn(args, options) as never);
const workers = dbPath
  ? await new DbGateway(':memory:', new Database(dbPath, { readonly: true })).call(
      workStartedSessionReads,
      'slotWorkers',
      'claude-desktop'
    )
  : [];
const desktop = live.filter((session) => session.owner === 'desktop');
const target = { sessionId: 'local_verify-target', title: 'verify target' };
const plan = planDesktopSlot(target, records, live, workers, new Map(), Date.now(), cap);
console.log(
  `cap=${cap} desktopProcesses=${desktop.length} workers=${workers.length} released=${workers.filter((worker) => worker.released).length} named=${workers.filter((worker) => worker.named).length}`
);
if ('value' in plan) {
  console.log(`plan=${plan.value.length ? 'free' : 'room'} actions=${plan.value.length}`);
  for (const { archive, target: victim } of plan.value)
    console.log(`${archive ? 'archive' : 'remote-control-off'}\t${victim.sessionId.slice(0, 14)}`);
} else {
  console.log(`plan=blocked reason=${plan.reason.ok ? '' : plan.reason.reason}`);
  console.log(plan.reason.ok ? '' : plan.reason.detail);
}
