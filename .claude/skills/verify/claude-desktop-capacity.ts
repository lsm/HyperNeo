#!/usr/bin/env bun
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readLiveClaudeSessions } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import {
  desktopProcessCap,
  RC_TOGGLE_TITLE,
  remoteControlSlots,
  requireDesktopSlots,
} from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { readClaudeDesktopRecordFiles } from '../../../packages/daemon/src/storage/claude-desktop-read.ts';

const sessionsDir =
  process.argv[2] ??
  join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const records = readClaudeDesktopRecordFiles(sessionsDir);
const live = await readLiveClaudeSessions(
  (args, options) => Bun.spawn(args, options) as never
);
const cap = desktopProcessCap();
const running = live.filter((session) => session.owner === 'desktop' && session.pid).length;
const helperNeeded = remoteControlSlots({ sessionId: 'none', title: RC_TOGGLE_TITLE }, records, live);
const gate = requireDesktopSlots(helperNeeded, records, live, cap);
console.log(`cap=${cap} desktopRunning=${running} helperSlotsNeeded=${helperNeeded}`);
console.log('reason' in gate ? `blocked: ${gate.reason.ok ? '' : gate.reason.detail}` : 'admitted');
