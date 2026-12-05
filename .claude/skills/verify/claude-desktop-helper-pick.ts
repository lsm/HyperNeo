#!/usr/bin/env bun
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readLiveClaudeSessions } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { findRcToggle, retireCompacted } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { readClaudeDesktopRecordFiles } from '../../../packages/daemon/src/storage/claude-desktop-read.ts';

const sessionsDir =
  process.argv[2] ??
  join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const records = readClaudeDesktopRecordFiles(sessionsDir);
const live = await readLiveClaudeSessions((args, options) => Bun.spawn(args, options) as never);
const running = new Set(live.map((session) => session.sessionId));
const deps = { projectsDir: join(homedir(), '.claude', 'projects') } as never;
for (const title of ['neo-helper', 'desktop-wake']) {
  const open = records.filter(
    (record) => record.title === title && !record.isArchived && record.cliSessionId
  );
  const { usable, retired } = await retireCompacted(records, deps, title);
  const pick = findRcToggle(usable, live, title);
  const action = !pick ? 'create' : pick.live ? 'reuse-live' : 'reopen';
  const liveCount = open.filter((record) => running.has(record.cliSessionId as string)).length;
  console.log(
    `${title}: open=${open.length} live=${liveCount} action=${action} pick=${pick?.record.sessionId.slice(0, 14) ?? '-'} retire=${retired.map((record) => record.sessionId.slice(0, 14)).join(',') || '-'}`
  );
}
