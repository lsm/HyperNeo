#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ClaudeDesktopAdapterDeps,
  ClaudeLiveSession,
} from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import {
  desktopHelperTitle,
  openCurrentDesktopHelper,
} from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { readClaudeDesktopRecordFiles } from '../../../packages/daemon/src/storage/claude-desktop-read.ts';
import { CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF } from '../../../packages/prompts/src/mod.ts';

const home = mkdtempSync(join(tmpdir(), 'helper-pick-'));
try {
  const sessionsDir = join(home, 'sessions');
  const scope = join(sessionsDir, 'account', 'scope');
  const projectsDir = join(home, 'projects');
  const project = join(projectsDir, home.replace(/[/.]/g, '-'));
  mkdirSync(scope, { recursive: true });
  mkdirSync(project, { recursive: true });
  const transcript = (id: string) => join(project, `${id}.jsonl`);
  const live: ClaudeLiveSession[] = [];
  const launches: string[] = [];
  const briefs: string[] = [];
  let clock = 0;

  function save(id: string, lastActivityAt: number, isArchived = false) {
    const record = {
      sessionId: `local_${id}`,
      cliSessionId: id,
      title: desktopHelperTitle(id),
      cwd: home,
      permissionMode: 'auto',
      isArchived,
      lastActivityAt,
    };
    writeFileSync(join(scope, `${record.sessionId}.json`), JSON.stringify(record));
  }

  function start(id: string) {
    live.push({
      sessionId: id,
      owner: 'desktop',
      status: 'idle',
      name: desktopHelperTitle(id),
      pid: live.length + 1,
    });
  }

  const deps: ClaudeDesktopAdapterDeps = {
    sessionsDir,
    projectsDir,
    homeDir: home,
    helperDir: home,
    machine: 'fixture',
    liveSessions: async () => live,
    folderExists: () => true,
    makeFolder: () => {},
    gitCheckout: async () => null,
    newId: () => 'fresh',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    spawn(args) {
      if (args.includes('--session-id')) {
        launches.push('create');
        save(args[args.indexOf('--session-id') + 1], 1);
      } else {
        assert(args.includes('--desktop') && args.includes('--resume'));
        const id = args[args.indexOf('--resume') + 1];
        launches.push(`resume ${id}`);
        start(id);
      }
      return {
        stdout: new Response('').body,
        stderr: new Response('').body,
        exited: Promise.resolve(0),
        exitCode: 0,
        kill: () => {},
      };
    },
    async sendInbox(id, message) {
      assert.equal(message, CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF);
      briefs.push(id);
      appendFileSync(
        transcript(id),
        [
          JSON.stringify({ type: 'user', uuid: 'brief', message: { content: message } }),
          JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Ready.' }], stop_reason: 'end_turn' },
          }),
          '',
        ].join('\n')
      );
      return {
        ok: true,
        value: { delivered: true, receipt: { executionId: id, inputId: 'brief' } },
      };
    },
  };

  async function check(
    action: string,
    pick: string,
    expectedLaunches: string[],
    expectedBriefs: string[] = []
  ) {
    const open = readClaudeDesktopRecordFiles(sessionsDir).filter(
      (r) => r.cliSessionId && r.title === desktopHelperTitle(r.cliSessionId) && !r.isArchived
    );
    const running = open.filter((r) => live.some((s) => s.sessionId === r.cliSessionId));
    const result = await openCurrentDesktopHelper(deps, {
      from: 'session:neo',
      caller: { source: 'internal' },
    });
    assert('value' in result, JSON.stringify(result));
    assert.equal(result.value.record.cliSessionId, pick);
    assert.deepEqual(launches.splice(0), expectedLaunches);
    assert.deepEqual(briefs, expectedBriefs);
    console.log(
      `Desktop helper: open=${open.length} live=${running.length} action=${action} pick=${result.value.record.sessionId} briefs=${briefs.length}`
    );
  }

  await check('create', 'fresh', ['create', 'resume fresh']);
  live.length = 0;
  await check('reopen', 'fresh', ['resume fresh']);
  save('newer', 2);
  save('archived', 3, true);
  start('archived');
  await check('reuse-live', 'fresh', []);
  start('newer');
  await check('reuse-live', 'newer', []);
  writeFileSync(transcript('newer'), '{"type":"user","isCompactSummary":true}\n');
  await check('reuse-live', 'fresh', []);
  live.length = 0;
  deps.processCap = 1;
  start('worker');
  const full = await openCurrentDesktopHelper(deps);
  assert('reason' in full && !full.reason.ok);
  assert.match(full.reason.detail ?? '', /no free slot/);
  assert.deepEqual(launches, []);
  console.log('Full Desktop without a live helper: no launch.');
  live.length = 0;
  start('newer');
  live[0].status = 'running';
  await check('reuse-live', 'newer', [], ['newer']);
} finally {
  rmSync(home, { recursive: true, force: true });
}
