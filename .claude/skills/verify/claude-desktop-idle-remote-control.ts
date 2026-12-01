#!/usr/bin/env bun
import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readLiveClaudeSessions } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { pickIdleRemoteControl } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { readClaudeDesktopRecordFiles } from '../../../packages/daemon/src/storage/claude-desktop-read.ts';

const sessionsDir =
  process.argv[2] ??
  join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const dbPath = process.argv[3];
const records = readClaudeDesktopRecordFiles(sessionsDir);
const live = await readLiveClaudeSessions((args, options) => Bun.spawn(args, options) as never);
const idle = pickIdleRemoteControl(records, live, new Map(), Date.now());
const db = dbPath ? new Database(dbPath, { readonly: true }) : null;
const owned = (id: string) =>
  !!db
    ?.query(
      "SELECT 1 FROM work_started_sessions WHERE adapter = 'claude-desktop' AND id = ? AND kind = 'worker'"
    )
    .get(id);
let turnedOff = 0;
for (const target of idle) {
  const mine = owned(target.sessionId);
  if (mine) turnedOff++;
  console.log(`${target.sessionId.slice(0, 14)}\t${mine ? 'owned: would turn off' : 'not owned: kept'}`);
}
console.log(
  `remoteControlOn=${records.filter((record) => record.bridgeSessionIds?.length && !record.isArchived).length} idleCandidates=${idle.length} wouldTurnOff=${turnedOff}`
);
