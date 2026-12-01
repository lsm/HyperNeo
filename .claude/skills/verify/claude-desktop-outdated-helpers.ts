#!/usr/bin/env bun
import { CLAUDE_DESKTOP_HELPER_BRIEF, CLAUDE_DESKTOP_WAKE_BRIEF } from '../../../packages/prompts/src/mod.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readClaudeFirstInput } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { readClaudeDesktopRecordFiles } from '../../../packages/daemon/src/storage/claude-desktop-read.ts';

const sessionsDir =
  process.argv[2] ??
  join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const projectsDir = join(homedir(), '.claude', 'projects');
const briefs: Record<string, string> = {
  'neo-helper': CLAUDE_DESKTOP_HELPER_BRIEF.trim(),
  'desktop-wake': CLAUDE_DESKTOP_WAKE_BRIEF.trim(),
};
const records = readClaudeDesktopRecordFiles(sessionsDir);
for (const [title, brief] of Object.entries(briefs)) {
  let current = 0;
  let outdated = 0;
  for (const record of records) {
    if (record.title !== title || record.isArchived || !record.cliSessionId) continue;
    const first = await readClaudeFirstInput(record, { projectsDir });
    if (first !== null && first.trim() !== brief) outdated++;
    else current++;
  }
  console.log(`${title}: open=${current + outdated} current=${current} outdatedToArchive=${outdated}`);
}
