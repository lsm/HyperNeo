#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type ClaudeDesktopAdapterDeps,
  readLiveClaudeSessions,
} from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { runClaudeHelperArchive } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';

const home = homedir();
const sessionsDir =
  process.argv[2] ?? join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const target = { sessionId: 'local_verify-target', title: 'verify target' };
const starts: string[] = [];
const spawned: string[][] = [];
let ticks = 0;
const deps = {
  sessionsDir,
  projectsDir: join(home, '.claude', 'projects'),
  machine: 'laptop',
  liveSessions: () => readLiveClaudeSessions((args, options) => Bun.spawn(args, options) as never),
  folderExists: existsSync,
  makeFolder: () => {},
  homeDir: home,
  helperDir: join(home, '.hyperneo', 'claude-desktop-helper'),
  gitCheckout: async () => null,
  newId: () => `verify-${ticks++}`,
  sleep: async () => {},
  now: () => Date.now(),
  spawn: (args: string[]) => {
    spawned.push(args);
    return {
      stdout: new Response('').body,
      stderr: new Response('').body,
      exited: Promise.resolve(1),
      exitCode: 1,
      kill: () => {},
    };
  },
  startSession: async (id: string) => {
    starts.push(id);
    return { reason: { ok: false, reason: 'not_delivered', detail: 'verify: not started' } };
  },
} as unknown as ClaudeDesktopAdapterDeps;

const result = await runClaudeHelperArchive(target, deps);
console.log(
  `archive ok=${result.ok} starts=${starts.length} helperCreates=${spawned.filter((a) => a.includes('--session-id')).length} startsAsked=${starts.join(',') || '-'}`
);
