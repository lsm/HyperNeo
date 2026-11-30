#!/usr/bin/env bun
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_DESKTOP_HELPER_BRIEF, CLAUDE_DESKTOP_WAKE_BRIEF } from '../../../packages/prompts/src/mod.ts';
import { readClaudeFirstInput } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { readClaudeDesktopRecordFiles } from '../../../packages/daemon/src/storage/claude-desktop-read.ts';

const home = homedir();
const sessionsDir =
  process.argv[2] ?? join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const projectsDir = process.argv[3] ?? join(home, '.claude', 'projects');
const briefs: Record<string, string> = {
  'desktop-wake': CLAUDE_DESKTOP_WAKE_BRIEF,
  'neo-helper': CLAUDE_DESKTOP_HELPER_BRIEF,
};

const helpers = readClaudeDesktopRecordFiles(sessionsDir).filter(
  (record) => record.title in briefs && !record.isArchived && record.cliSessionId
);
let outdated = 0;
for (const record of helpers) {
  const first = await readClaudeFirstInput(record, { projectsDir });
  const state =
    first === null
      ? 'unreadable (kept)'
      : first.trim() === briefs[record.title].trim()
        ? 'current (reused)'
        : 'outdated (replaced)';
  if (state.startsWith('outdated')) outdated++;
  console.log(`${record.title}\t${record.sessionId.slice(0, 14)}\t${state}`);
}
console.log(`helpers=${helpers.length} outdated=${outdated}`);
