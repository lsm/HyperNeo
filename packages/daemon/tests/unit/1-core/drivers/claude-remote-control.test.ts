import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { ClaudeDesktopAdapterDeps } from '../../../../src/lib/drivers/claude-desktop-adapter';
import {
  awaitAppArchive,
  findRcToggle,
  openRcToggle,
  runClaudeHelperArchive,
  runClaudeHelperUnarchive,
  requireDisconnectedTarget,
  runClaudeDesktopWake,
  runClaudeRemoteControlIdleOff,
  runClaudeRemoteControlRequest,
  withClaudeRemoteControl,
} from '../../../../src/lib/drivers/claude-remote-control';
import * as remoteControl from '../../../../src/lib/drivers/claude-remote-control';
import type { WorkAdapter, WorkSummary } from '../../../../src/lib/drivers/types';
import { CLAUDE_DESKTOP_WAKE_BRIEF } from '@hyperneo/prompts';

function record(id: string, fields: Record<string, unknown> = {}) {
  return {
    sessionId: `local_${id}`,
    cliSessionId: `cli-${id}`,
    title: id,
    isArchived: false,
    lastActivityAt: 0,
    permissionMode: 'auto',
    ...fields,
  };
}

const target = { sessionId: 'local_t1', title: 'Fix the parser' };
const idleDeps = {
  liveSessions: async () => [],
  sleep: async () => {},
  now: () => 0,
} as unknown as ClaudeDesktopAdapterDeps;

describe('findRcToggle', () => {
  test('prefers a live neo-helper, then the newest, and skips archived or other sessions', () => {
    const records = [
      record('old', { title: 'neo-helper', lastActivityAt: 9 }),
      record('live', { title: 'neo-helper', lastActivityAt: 1 }),
      record('gone', { title: 'neo-helper', isArchived: true, lastActivityAt: 99 }),
      record('other', { title: 'something else', lastActivityAt: 50 }),
    ];
    expect(findRcToggle(records, [{ sessionId: 'cli-live', status: 'idle' }])).toMatchObject({
      record: { sessionId: 'local_live' },
      live: true,
    });
    expect(findRcToggle(records, [])).toMatchObject({
      record: { sessionId: 'local_old' },
      live: false,
    });
    expect(findRcToggle([record('other')], [])).toBeNull();
  });
});

describe('requireDisconnectedTarget', () => {
  test('asks only for sessions whose Remote Control was never set', () => {
    expect(requireDisconnectedTarget(target, [record('t1')])).toEqual({ value: target });
    expect(requireDisconnectedTarget(target, [])).toMatchObject({
      reason: { ok: false, reason: 'not_found' },
    });
    const connected = record('t1', { bridgeSessionIds: ['session_01Abc'] });
    expect('reason' in requireDisconnectedTarget(target, [connected])).toBe(true);
    const off = record('t1', { remoteControlUserEnabled: false });
    expect('reason' in requireDisconnectedTarget(target, [off])).toBe(true);
    expect(requireDisconnectedTarget(target, [off], new Map([['local_t1', 1]]))).toEqual({
      value: target,
    });
    expect('reason' in requireDisconnectedTarget({ ...target, title: 'neo-helper' }, [])).toBe(
      true
    );
  });
});

describe('runClaudeRemoteControlRequest, openRcToggle and runClaudeDesktopWake', () => {
  let dir: string;
  let spawned: Array<{ args: string[]; cwd?: string }>;
  let live: Array<{
    sessionId: string;
    status: string;
    name?: string;
    pid?: number;
    owner?: 'desktop' | 'cli' | 'unknown';
  }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-rc-'));
    mkdirSync(join(dir, 'acct/scope'), { recursive: true });
    spawned = [];
    live = [];
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (value: Record<string, unknown>) =>
    writeFileSync(
      join(dir, 'acct/scope', `${String(value.sessionId)}.json`),
      JSON.stringify(value)
    );

  function deps(): ClaudeDesktopAdapterDeps {
    return {
      sessionsDir: dir,
      projectsDir: join(dir, 'projects'),
      machine: 'laptop',
      liveSessions: async () => live,
      listProcesses: async () =>
        live
          .filter((session) => session.owner === 'cli')
          .map((session) => ({
            pid: session.pid!,
            ppid: 1,
            elapsedSeconds: 1,
            command: 'claude --permission-mode auto',
          })),
      folderExists: () => true,
      makeFolder: () => {},
      homeDir: '/Users/test',
      gitCheckout: async () => null,
      newId: () => 'new-rc',
      sleep: async () => {},
      now: () => 0,
      spawn: (args, options) => {
        spawned.push({ args, cwd: options?.cwd });
        if (args.includes('--desktop')) {
          const id = args[args.indexOf('--resume') + 1];
          if (id === 'new-rc')
            write({
              ...record(id),
              cliSessionId: id,
              title: 'desktop-wake',
              cwd: '/Users/test',
              permissionMode: 'acceptEdits',
            });
          live.push({
            sessionId: args[args.indexOf('--resume') + 1],
            status: 'idle',
            name: 'neo-helper',
            pid: 1,
            owner: 'desktop',
          });
        }
        return {
          stdout: new Response('').body,
          stderr: new Response('').body,
          exited: Promise.resolve(0),
          exitCode: 0,
          kill: () => {},
        };
      },
    };
  }

  const relayed = () => spawned.find((call) => call.args.includes('HyperNeo relay'))?.args.at(-1);

  test('refuses to open a replacement when a pinned legacy helper holds the last slot', async () => {
    write(
      record('wake', {
        title: 'desktop-wake',
        cwd: '/Users/test',
        remoteControlUserEnabled: true,
        bridgeSessionIds: ['session_01Abc'],
      })
    );
    live = [
      { sessionId: 'cli-wake', name: 'desktop-wake', status: 'idle', pid: 9, owner: 'desktop' },
    ];

    const openCurrentDesktopHelper = Reflect.get(remoteControl, 'openCurrentDesktopHelper');
    expect(typeof openCurrentDesktopHelper).toBe('function');
    expect(await openCurrentDesktopHelper({ ...deps(), processCap: 1 })).toMatchObject({
      reason: {
        ok: false,
        reason: 'not_delivered',
        detail: expect.stringContaining('no free slot'),
      },
    });
    expect(spawned).toEqual([]);
  });

  test.each(['unknown', 'ambiguous'] as const)(
    'native wake refuses a %s target owner before opening or requesting any helper',
    async (owner) => {
      write(record('t1'));
      live =
        owner === 'ambiguous'
          ? [
              { sessionId: 'cli-t1', status: 'idle', pid: 1, owner: 'desktop' },
              { sessionId: 'cli-t1', status: 'idle', pid: 2, owner: 'desktop' },
            ]
          : [{ sessionId: 'cli-t1', status: 'idle', pid: 1, owner }];
      expect(await runClaudeDesktopWake(target, 'Do not deliver', deps())).toMatchObject({
        ok: false,
        reason: 'unreachable',
      });
      expect(spawned).toEqual([]);
    }
  );

  test('a CLI owner accepts direct inbox input without requiring Desktop ownership', async () => {
    write(record('t1'));
    live = [{ sessionId: 'cli-t1', status: 'idle', pid: 1, owner: 'cli' }];
    const context = {
      from: 'session:neo',
      caller: { source: 'internal' as const, role: 'neo' as const },
    };
    const receipt = { executionId: 'cli-t1', inputId: 'pending-input' };
    const received: string[] = [];
    const result = await runClaudeDesktopWake(
      target,
      'next task',
      {
        ...deps(),
        sendInbox: async (_id, message) => {
          received.push(message);
          return { ok: true, value: { delivered: false, receipt } };
        },
      },
      context
    );
    expect(received).toEqual(['next task']);
    expect(result).toMatchObject({
      ok: true,
      value: { delivered: false, unconfirmed: true, receipt },
    });
    expect(spawned).toEqual([]);
  });

  test('refuses a CLI-owned RC helper without sending or changing its permissions', async () => {
    write(record('rc', { title: 'neo-helper', cwd: '/Users/test' }));
    write(record('t1'));
    live = [
      { sessionId: 'cli-rc', status: 'idle', pid: 1, owner: 'cli' },
      { sessionId: 'cli-t1', status: 'idle', pid: 9, owner: 'desktop' as const },
    ];
    let sends = 0;
    expect(
      await runClaudeRemoteControlRequest(
        target,
        {
          ...deps(),
          sendInbox: async () => {
            sends++;
            return { ok: true, value: { delivered: true } };
          },
        },
        new Map()
      )
    ).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(sends).toBe(0);
    expect(spawned).toEqual([]);
  });

  test('reports a failed auto relay after opening neo-helper in Desktop', async () => {
    write(record('rc', { title: 'neo-helper', cwd: '/Users/test' }));
    write(record('t1'));
    live = [{ sessionId: 'cli-t1', status: 'idle', pid: 9, owner: 'desktop' as const }];
    const outcome = await runClaudeRemoteControlRequest(target, deps(), new Map());
    expect(outcome).toMatchObject({ ok: false, reason: 'not_delivered' });
    expect(spawned[0].args[spawned[0].args.indexOf('--resume') + 1]).toBe('cli-rc');
    expect(relayed()).toContain('Please turn on Remote Control');
  });

  test('creates and opens neo-helper with its brief when none exists', async () => {
    write(record('t1'));
    live = [{ sessionId: 'cli-t1', status: 'idle', pid: 9, owner: 'desktop' as const }];
    await runClaudeRemoteControlRequest(target, deps(), new Map());
    const prepare = spawned.find((call) => call.args.includes('--session-id'))!.args;
    expect(prepare[prepare.indexOf('-n') + 1]).toBe('neo-helper');
    expect(prepare.at(-1)).toContain('You are neo-helper');
    expect(prepare.at(-1)).toContain('archive_session');
    const opened = spawned.find((call) => call.args.includes('--desktop'))!.args;
    expect(opened[opened.indexOf('--resume') + 1]).toBe('new-rc');
    expect(relayed()).toContain('Please turn on Remote Control');
  });

  function helperTranscript() {
    write(record('rc', { title: 'neo-helper', cwd: '/Users/test' }));
    live = [{ sessionId: 'cli-rc', pid: 1, name: 'neo-helper', owner: 'desktop', status: 'idle' }];
    const project = join(dir, 'projects/-Users-test');
    mkdirSync(project, { recursive: true });
    const transcript = join(project, 'cli-rc.jsonl');
    writeFileSync(transcript, '');
    return transcript;
  }

  test('turns Remote Control off only for owned workers idle for half an hour', async () => {
    helperTranscript();
    const now = 60 * 60_000;
    const workers = {
      idle: { lastActivityAt: 0 },
      human: { lastActivityAt: 0 },
      active: { lastActivityAt: now - 60_000 },
      focused: { lastActivityAt: 0, lastFocusedAt: now - 60_000 },
      busy: { lastActivityAt: 0 },
      off: { lastActivityAt: 0, remoteControlUserEnabled: false },
      stale: { lastActivityAt: 0, remoteControlUserEnabled: undefined },
    };
    for (const [id, fields] of Object.entries(workers)) {
      write(
        record(id, {
          bridgeSessionIds: ['session_01Abc'],
          remoteControlUserEnabled: true,
          ...fields,
        })
      );
      live.push({
        sessionId: `cli-${id}`,
        status: id === 'busy' ? 'busy' : 'idle',
        pid: 10,
        owner: 'desktop',
      });
    }
    const sweepDeps = {
      ...deps(),
      now: () => now,
      trustedWorker: async (id: string) => id !== 'local_human',
    } as ClaudeDesktopAdapterDeps;
    await runClaudeRemoteControlIdleOff(sweepDeps);
    await runClaudeRemoteControlIdleOff(sweepDeps);
    const sent = spawned
      .filter((call) => call.args.includes('HyperNeo relay'))
      .map((call) => call.args.at(-1));
    expect(sent).toEqual([
      expect.stringContaining(
        'Please turn off Remote Control for the Claude Code session local_idle'
      ),
    ]);
  });

  test('the idle sweep does not inspect live sessions when nothing has Remote Control on', async () => {
    write(record('plain'));
    let probes = 0;
    expect(
      await runClaudeRemoteControlIdleOff({
        ...deps(),
        liveSessions: async () => {
          probes++;
          return [];
        },
      })
    ).toEqual({ ok: true, value: { requested: 0 } });
    expect(probes).toBe(0);
  });

  test.each([
    ['before the sweep', true],
    ['during the sweep', false],
  ] as const)('keeps Remote Control on for a worker linked %s', async (_when, initiallyLinked) => {
    helperTranscript();
    write(
      record('linked', {
        bridgeSessionIds: ['session_01Abc'],
        remoteControlUserEnabled: true,
      })
    );
    live.push({ sessionId: 'cli-linked', status: 'idle', pid: 10, owner: 'desktop' });
    let linked = initiallyLinked;
    const result = await runClaudeRemoteControlIdleOff({
      ...deps(),
      now: () => 60 * 60_000,
      trustedWorker: async () => true,
      linkedSession: async (id) => {
        const protectedNow = linked && id === 'local_linked';
        linked = true;
        return protectedNow;
      },
    });
    expect(result).toEqual({ ok: true, value: { requested: 0 } });
    expect(relayed()).toBeUndefined();
  });

  test('keeps Remote Control on for a worker the human opens while the sweep runs', async () => {
    helperTranscript();
    const now = 60 * 60_000;
    write(
      record('opened', {
        bridgeSessionIds: ['session_01Abc'],
        remoteControlUserEnabled: true,
        lastActivityAt: 0,
      })
    );
    live.push({ sessionId: 'cli-opened', status: 'idle', pid: 10, owner: 'desktop' });
    let probes = 0;
    const shared = {
      ...deps(),
      now: () => now,
      trustedWorker: async () => true,
      liveSessions: async () => {
        if (++probes === 2)
          await wrapped.remoteControl?.({ adapter: 'claude-desktop', id: 'local_opened' });
        return live;
      },
    } as ClaudeDesktopAdapterDeps;
    const wrapped = withClaudeRemoteControl(
      {
        id: 'claude-desktop',
        capabilities: ['start'],
        find: async () => [],
        start: async () => ({ ok: true, value: {} }),
      } as unknown as WorkAdapter,
      shared,
      async () => ({ ok: true, value: { delivered: true } })
    );
    await runClaudeRemoteControlIdleOff(shared);
    expect(probes).toBeGreaterThanOrEqual(2);
    expect(relayed()).toBeUndefined();
  });

  test('asks neo-helper to archive and confirms only from the app record', async () => {
    const transcript = helperTranscript();
    write(record('t1'));
    let now = 0;
    const base = deps();
    const result = await runClaudeHelperArchive(target, {
      ...base,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      spawn: (args, options) => {
        const child = base.spawn(args, options);
        if (args.includes('HyperNeo relay')) {
          writeFileSync(
            transcript,
            JSON.stringify({
              type: 'user',
              uuid: 'archive-request',
              content: `<cross-session-message>${args.at(-1)}</cross-session-message>`,
            }) + '\n'
          );
          write(record('t1', { isArchived: true, archiveSetAtMs: 1 }));
        }
        return child;
      },
    });
    expect(result).toEqual({ ok: true, value: { archived: true } });
    expect(relayed()).toContain('Please archive the Claude Code session local_t1 (Fix the parser)');
  });

  test.each([
    ['confirms a fresh open app record', false],
    ['refuses an archived app record after the request', true],
  ] as const)('asks neo-helper to unarchive and %s', async (_label, stillArchived) => {
    const transcript = helperTranscript();
    write(record('t1', { isArchived: true, archiveSetAtMs: 1 }));
    let now = 0;
    const base = deps();
    const result = await runClaudeHelperUnarchive(target, {
      ...base,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      spawn: (args, options) => {
        const child = base.spawn(args, options);
        if (args.includes('HyperNeo relay')) {
          writeFileSync(
            transcript,
            JSON.stringify({
              type: 'user',
              uuid: 'unarchive-request',
              content: `<cross-session-message>${args.at(-1)}</cross-session-message>`,
            }) + '\n'
          );
          if (!stillArchived) write(record('t1', { isArchived: false, archiveSetAtMs: 1 }));
        }
        return child;
      },
    });
    expect(result).toMatchObject(
      stillArchived
        ? { ok: false, reason: 'not_delivered' }
        : { ok: true, value: { unarchived: true } }
    );
    expect(relayed()).toContain(
      'Please unarchive the Claude Code session local_t1 (Fix the parser)'
    );
  });

  test('asks neo-helper again only after ten minutes, and right away after a failed send', async () => {
    const transcript = helperTranscript();
    write(record('t1'));
    let now = 0;
    let accept = false;
    const base = deps();
    const archiveDeps = {
      ...base,
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
      spawn: ((args, options) => {
        const child = base.spawn(args, options);
        if (accept && args.includes('HyperNeo relay'))
          appendFileSync(
            transcript,
            JSON.stringify({
              type: 'user',
              uuid: `request-${now}`,
              content: `<cross-session-message>${args.at(-1)}</cross-session-message>`,
            }) + '\n'
          );
        return child;
      }) as ClaudeDesktopAdapterDeps['spawn'],
    };
    const requests = () => spawned.filter((call) => call.args.includes('HyperNeo relay')).length;
    expect(await runClaudeHelperArchive(target, archiveDeps)).toMatchObject({ ok: false });
    expect(await runClaudeHelperArchive(target, archiveDeps)).toMatchObject({ ok: false });
    expect(requests()).toBe(2);
    accept = true;
    expect(await runClaudeHelperArchive(target, archiveDeps)).toMatchObject({
      ok: false,
      detail: expect.stringContaining('was asked to archive'),
    });
    expect(requests()).toBe(3);
    expect(await runClaudeHelperArchive(target, archiveDeps)).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      detail: expect.stringContaining('waiting for Claude Desktop'),
    });
    expect(requests()).toBe(3);
    now += 10 * 60_000;
    await runClaudeHelperArchive(target, archiveDeps);
    expect(requests()).toBe(4);
  });

  test('never asks neo-helper to archive itself', async () => {
    const result = await runClaudeHelperArchive(
      { sessionId: 'local_helper', title: 'neo-helper' },
      deps()
    );
    expect(result).toEqual({
      ok: false,
      reason: 'unsupported',
      detail: 'neo-helper never archives itself.',
    });
    expect(spawned).toHaveLength(0);
  });

  test('reports an archive the app has not made yet without waiting or touching the record', async () => {
    write(record('t1', { isArchived: true }));
    const before = readFileSync(join(dir, 'acct/scope/local_t1.json'), 'utf8');
    let now = 0;
    const result = await awaitAppArchive({ ok: true, value: { delivered: true } }, target, {
      ...deps(),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'not_delivered' });
    expect(now).toBe(0);
    expect(readFileSync(join(dir, 'acct/scope/local_t1.json'), 'utf8')).toBe(before);
    expect(
      await awaitAppArchive({ ok: false, reason: 'busy', detail: 'live turn' }, target, deps())
    ).toEqual({ ok: false, reason: 'busy', detail: 'live turn' });
  });

  test('concurrent native wakes share one helper preparation and import', async () => {
    let finish!: (code: number) => void;
    const prepared = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const base = deps();
    const shared = {
      ...base,
      spawn: ((args, options) => {
        const child = base.spawn(args, options);
        return args.includes('--session-id') ? { ...child, exited: prepared } : child;
      }) as ClaudeDesktopAdapterDeps['spawn'],
    };
    const first = openRcToggle([], [], shared, 'desktop-wake');
    const second = openRcToggle([], [], shared, 'desktop-wake');
    await vi.waitFor(() =>
      expect(spawned.some((call) => call.args.includes('--session-id'))).toBe(true)
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    finish(0);
    const results = await Promise.all([first, second]);
    expect(results.every((result) => 'value' in result)).toBe(true);
    expect(spawned.filter((call) => call.args.includes('--session-id'))).toHaveLength(1);
    expect(spawned.filter((call) => call.args.includes('--desktop'))).toHaveLength(1);
    expect(await openRcToggle([], [], shared, 'desktop-wake')).toMatchObject({
      value: { record: { sessionId: 'local_new-rc' } },
    });
    expect(spawned.filter((call) => call.args.includes('--session-id'))).toHaveLength(1);
  });

  test('a fresh helper is prepared in auto mode when no mode is configured', async () => {
    await openRcToggle([], [], deps(), 'desktop-wake');
    const prepare = spawned[0].args;
    expect(prepare[prepare.indexOf('--permission-mode') + 1]).toBe('auto');
  });

  test('a stopped desktop-wake is reopened by id instead of preparing a second helper', async () => {
    const old = record('old', {
      title: 'desktop-wake',
      cwd: '/Users/test',
      permissionMode: 'bypassPermissions',
    });
    write(old);
    const result = await openRcToggle([old], [], deps(), 'desktop-wake');
    expect(result).toMatchObject({
      value: { record: { sessionId: 'local_old', permissionMode: 'bypassPermissions' } },
    });
    expect(spawned.some((call) => call.args.includes('--session-id'))).toBe(false);
    const desktopArgs = spawned.find((call) => call.args.includes('--desktop'))!.args;
    expect(desktopArgs[desktopArgs.indexOf('--resume') + 1]).toBe('cli-old');
  });

  test.each(['desktop-wake', 'neo-helper'])(
    'a live %s prepared with an older brief is reused, and no new helper is opened',
    async (title) => {
      const old = record('old', { title, cwd: '/Users/test', lastActivityAt: 9 });
      write(old);
      const project = join(dir, 'projects/-Users-test');
      mkdirSync(project, { recursive: true });
      writeFileSync(
        join(project, 'cli-old.jsonl'),
        `${JSON.stringify({ type: 'user', message: { content: `You are ${title}, an older brief.` } })}\n`
      );
      live = [{ sessionId: 'cli-old', status: 'idle', name: title, pid: 1, owner: 'desktop' }];
      const result = await openRcToggle([old], live, deps(), title);
      expect(result).toMatchObject({ value: { record: { sessionId: 'local_old' } } });
      expect(spawned).toEqual([]);
    }
  );

  test('a desktop-wake prepared with the current brief is reused', async () => {
    const current = record('cur', { title: 'desktop-wake', cwd: '/Users/test' });
    write(current);
    const project = join(dir, 'projects/-Users-test');
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, 'cli-cur.jsonl'),
      `${JSON.stringify({ type: 'user', message: { content: CLAUDE_DESKTOP_WAKE_BRIEF } })}\n`
    );
    live = [
      { sessionId: 'cli-cur', status: 'idle', name: 'desktop-wake', pid: 1, owner: 'desktop' },
    ];
    const result = await openRcToggle([current], live, deps(), 'desktop-wake');
    expect(result).toMatchObject({ value: { record: { sessionId: 'local_cur' } } });
    expect(spawned).toEqual([]);
  });

  test('without a reply destination a live compacted neo-helper is kept, not doubled', async () => {
    const old = record('old', { title: 'neo-helper', cwd: '/Users/test' });
    write(old);
    const project = join(dir, 'projects/-Users-test');
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, 'cli-old.jsonl'),
      `${JSON.stringify({ type: 'user', isCompactSummary: true })}\n`
    );
    live = [{ sessionId: 'cli-old', status: 'idle', name: 'neo-helper', pid: 1, owner: 'desktop' }];
    const result = await openRcToggle([old], live, deps(), 'neo-helper');
    expect(result).toMatchObject({ value: { record: { sessionId: 'local_old' } } });
    expect(spawned).toEqual([]);
  });

  test('a compaction written after the transcript shrank is still found', async () => {
    const old = record('old', { title: 'neo-helper', cwd: '/Users/test' });
    write(old);
    const project = join(dir, 'projects/-Users-test');
    mkdirSync(project, { recursive: true });
    const transcript = join(project, 'cli-old.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', pad: 'x'.repeat(4000) })}\n`);
    const shared = deps();
    const context = { from: 'session:neo', caller: { source: 'internal' as const } };
    expect(await openRcToggle([old], [], shared, 'neo-helper', context)).toMatchObject({
      value: { record: { sessionId: 'local_old' } },
    });
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', isCompactSummary: true })}\n`);
    spawned.length = 0;
    const result = await openRcToggle([old], [], shared, 'neo-helper', context);
    expect(result).toMatchObject({ value: { record: { sessionId: 'local_new-rc' } } });
  });

  test.each(['desktop-wake', 'neo-helper'])(
    'a dead %s is reused without leaking replacement records',
    async (title) => {
      const old = record('old', { title, cwd: '/Users/test' });
      write(old);
      let now = 0;
      const base = deps();
      const result = await openRcToggle(
        [old],
        [],
        {
          ...base,
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
          spawn: (args, options) => {
            const child = base.spawn(args, options);
            live = [];
            return child;
          },
        },
        title
      );
      expect(result).toMatchObject({
        reason: {
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining(`Claude Code Desktop did not open ${title}.`),
        },
      });
      expect(spawned.filter((call) => call.args.includes('--session-id'))).toHaveLength(0);
      expect(spawned.filter((call) => call.args.includes('--desktop'))).toHaveLength(1);
    }
  );

  test('a helper Desktop cannot open is created once and retried only after ten minutes', async () => {
    let now = 0;
    const base = deps();
    const openDeps = {
      ...base,
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
      spawn: ((args, options) => {
        const child = base.spawn(args, options);
        live = [];
        return child;
      }) as ClaudeDesktopAdapterDeps['spawn'],
    };
    const created = () => spawned.filter((call) => call.args.includes('--session-id'));
    const imports = () => spawned.filter((call) => call.args.includes('--desktop'));
    expect(await openRcToggle([], [], openDeps)).toMatchObject({
      reason: { reason: 'not_delivered', detail: expect.stringContaining('did not open') },
    });
    expect(created()).toHaveLength(1);
    expect(imports()).toHaveLength(1);
    expect(await openRcToggle([], [], openDeps)).toMatchObject({
      reason: { reason: 'not_delivered', detail: expect.stringContaining('after ten minutes') },
    });
    expect(imports()).toHaveLength(1);
    now += 10 * 60_000;
    await openRcToggle([], [], openDeps);
    expect(created()).toHaveLength(1);
    expect(imports()).toHaveLength(2);
    const id = created()[0].args[created()[0].args.indexOf('--session-id') + 1];
    expect(imports()[1].args[imports()[1].args.indexOf('--resume') + 1]).toBe(id);
  });

  test.each(['auto', 'default', 'acceptEdits', 'bypassPermissions'])(
    'a live %s target receives directly using fresh mode without a helper',
    async (mode) => {
      write(
        record('t1', {
          cwd: '/Users/test',
          permissionMode: mode === 'bypassPermissions' ? 'auto' : 'bypassPermissions',
        })
      );
      live = [{ sessionId: 'cli-t1', pid: 1, name: 'target', owner: 'desktop', status: 'idle' }];
      const project = join(dir, 'projects/-Users-test');
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, 'cli-t1.jsonl'), '');
      const context = { from: 'session:origin', caller: { source: 'rpc' as const } };
      const result = await runClaudeDesktopWake(
        target,
        'Exact direct marker',
        {
          ...deps(),
          liveSessions: async () => {
            write(record('t1', { cwd: '/Users/test', permissionMode: mode }));
            return live;
          },
          sendInbox: async (id, message, receivedContext, fromMode) => {
            expect(id).toBe('cli-t1');
            expect(receivedContext).toEqual(context);
            expect(fromMode).toBe(mode === 'bypassPermissions' ? 'bypass' : 'prompting');
            writeFileSync(
              join(project, 'cli-t1.jsonl'),
              JSON.stringify({
                type: 'user',
                uuid: 'direct-input',
                message: { content: message },
              }) + '\n'
            );
            return {
              ok: true,
              value: {
                delivered: false,
                unconfirmed: true,
                receipt: { executionId: id, inputId: 'direct-input' },
              },
            };
          },
        },
        context
      );
      expect(result).toMatchObject({
        ok: true,
        value: { delivered: true, receipt: { inputId: 'direct-input' } },
      });
      expect(spawned).toEqual([]);
    }
  );

  test.each(['auto', 'default', 'acceptEdits', 'bypassPermissions'])(
    'retries an unconfirmed direct send using the freshly changed %s receiver mode',
    async (mode) => {
      const initial = record('t1', {
        cwd: '/Users/test',
        permissionMode: mode === 'bypassPermissions' ? 'auto' : 'bypassPermissions',
      });
      write(initial);
      live = [{ sessionId: 'cli-t1', pid: 1, name: 'target', owner: 'desktop', status: 'idle' }];
      const project = join(dir, 'projects/-Users-test');
      mkdirSync(project, { recursive: true });
      const transcript = join(project, 'cli-t1.jsonl');
      writeFileSync(transcript, '');
      let now = 0;
      const base = deps();
      const result = await runClaudeDesktopWake(
        target,
        'Fresh mode marker',
        {
          ...base,
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
          sendInbox: async () => {
            write({ ...initial, permissionMode: mode });
            return {
              ok: true,
              value: {
                delivered: false,
                unconfirmed: true,
                receipt: { executionId: 'cli-t1', inputId: 'held' },
              },
            };
          },
          spawn: (args, options) => {
            const child = base.spawn(args, options);
            if (args.includes('HyperNeo relay'))
              writeFileSync(
                transcript,
                JSON.stringify({
                  type: 'user',
                  uuid: 'retried',
                  content: '<cross-session-message>Fresh mode marker</cross-session-message>',
                }) + '\n'
              );
            return child;
          },
        },
        { from: 'session:origin', caller: { source: 'rpc' } }
      );
      expect(result).toMatchObject({
        ok: true,
        value: { delivered: true, receipt: { inputId: 'retried' } },
      });
      expect(spawned).toHaveLength(1);
      expect(spawned[0].args[spawned[0].args.indexOf('--permission-mode') + 1]).toBe(
        mode === 'bypassPermissions' ? mode : 'auto'
      );
    }
  );

  test.each([false, true])(
    'a failed retry reports mode and reason after inbox throws: %s',
    async (throws) => {
      write(record('t1', { cwd: '/Users/test', permissionMode: 'acceptEdits' }));
      live = [{ sessionId: 'cli-t1', pid: 1, name: 'target', owner: 'desktop', status: 'idle' }];
      const base = deps();
      const result = await runClaudeDesktopWake(
        target,
        'Refused marker',
        {
          ...base,
          sendInbox: async () => {
            if (throws) throw new Error('direct inbox exception');
            return { ok: false, reason: 'not_delivered', detail: 'direct held' };
          },
          spawn: (args, options) => ({
            ...base.spawn(args, options),
            exited: Promise.resolve(1),
            stderr: new Response('relay held').body,
          }),
        },
        { from: 'session:origin', caller: { source: 'rpc' } }
      );
      expect(result).toMatchObject({
        ok: false,
        reason: 'not_delivered',
        detail: expect.stringContaining('acceptEdits'),
      });
      if (!result.ok) expect(result.detail).toContain('relay held');
      expect(spawned).toHaveLength(1);
    }
  );

  test('a stopped auto Desktop target runs a headless turn without a warm spawn', async () => {
    write(record('t1', { cwd: '/Users/test', permissionMode: 'auto' }));
    const project = join(dir, 'projects/-Users-test');
    mkdirSync(project, { recursive: true });
    const transcript = join(project, 'cli-t1.jsonl');
    writeFileSync(transcript, '');
    const base = deps();
    const result = await runClaudeDesktopWake(
      target,
      'Cold marker',
      {
        ...base,
        spawn: (args, options) => {
          const child = base.spawn(args, options);
          if (args.includes('--resume') && !args.includes('--desktop'))
            writeFileSync(
              transcript,
              JSON.stringify({
                type: 'user',
                uuid: 'cold-input',
                message: { content: 'Cold marker' },
              }) +
                '\n' +
                JSON.stringify({
                  type: 'assistant',
                  message: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' },
                }) +
                '\n'
            );
          return child;
        },
      },
      { from: 'session:origin', caller: { source: 'rpc' } }
    );
    expect(result).toMatchObject({
      ok: true,
      value: { delivered: true, receipt: { inputId: 'cold-input' } },
    });
    expect(spawned).toHaveLength(1);
    const args = spawned[0].args;
    expect(args.slice(0, 6)).toEqual([
      'claude',
      '-p',
      '--resume',
      'cli-t1',
      '--permission-mode',
      'auto',
    ]);
    expect(args.slice(-2)).toEqual(['--', 'Cold marker']);
    expect(args).not.toContain('--settings');
    expect(args).not.toContain('--append-system-prompt');
  });

  describe('a target Desktop does not run', () => {
    const context = { from: 'session:neo', caller: { source: 'internal' as const } };
    const helpers = () => {
      write(record('t1', { title: target.title, cwd: '/Users/test' }));
      write(record('rc', { title: 'neo-helper', cwd: '/Users/test' }));
      write(record('wake', { title: 'desktop-wake', cwd: '/Users/test' }));
      live = [
        { sessionId: 'cli-rc', status: 'idle', name: 'neo-helper', pid: 1, owner: 'desktop' },
        { sessionId: 'cli-wake', status: 'idle', name: 'desktop-wake', pid: 2, owner: 'desktop' },
      ];
    };
    const inbox =
      (sent: Array<[string, string]>, applies = true) =>
      async (sessionId: string, message: string) => {
        sent.push([sessionId, message]);
        const on = /^Please turn on Remote Control for the Claude Code session (local_\w+)/.exec(
          message
        );
        if (on && applies) {
          const file = join(dir, 'acct/scope', `${on[1]}.json`);
          write({
            ...JSON.parse(readFileSync(file, 'utf8')),
            bridgeSessionIds: ['session_01On'],
            remoteControlUserEnabled: true,
          });
        }
        const inputId = `input-${sent.length}`;
        const project = join(dir, 'projects/-Users-test');
        mkdirSync(project, { recursive: true });
        appendFileSync(
          join(project, `${sessionId}.jsonl`),
          `${JSON.stringify({ type: 'user', uuid: inputId })}\n`
        );
        if (sessionId === 'cli-wake')
          live.push({ sessionId: 'cli-t1', status: 'busy', name: 't1', pid: 9, owner: 'desktop' });
        return {
          ok: true as const,
          value: { delivered: false, receipt: { executionId: sessionId, inputId } },
        };
      };

    test('is started by desktop-wake before neo-helper is asked', async () => {
      helpers();
      const sent: Array<[string, string]> = [];
      const outcome = await runClaudeRemoteControlRequest(
        target,
        { ...deps(), sendInbox: inbox(sent) },
        new Map(),
        context
      );
      expect(outcome).toMatchObject({ ok: true });
      expect(sent.map(([id]) => id)).toEqual(['cli-wake', 'cli-rc']);
      expect(sent[0][1]).toContain('"session_id":"local_t1"');
      expect(sent[1][1]).toContain('Please turn on Remote Control for the Claude Code session');
    });

    test('opens neo-helper before desktop-wake wakes the target', async () => {
      helpers();
      live = live.filter((session) => session.sessionId !== 'cli-rc');
      const sent: Array<[string, string]> = [];
      const send = inbox(sent);
      let helperOpenAtWake = false;
      await runClaudeRemoteControlRequest(
        target,
        {
          ...deps(),
          sendInbox: async (sessionId: string, message: string) => {
            if (sessionId === 'cli-wake')
              helperOpenAtWake = live.some((session) => session.sessionId === 'cli-rc');
            return send(sessionId, message);
          },
        },
        new Map(),
        context
      );
      expect(helperOpenAtWake).toBe(true);
    });

    test('asks again when Remote Control is still off, then reports the failure', async () => {
      helpers();
      const sent: Array<[string, string]> = [];
      const outcome = await runClaudeRemoteControlRequest(
        target,
        { ...deps(), sendInbox: inbox(sent, false) },
        new Map(),
        context
      );
      expect(outcome).toMatchObject({
        ok: false,
        reason: 'not_delivered',
        detail: expect.stringContaining('still shows it off'),
      });
      expect(
        sent.filter(([, message]) => message.startsWith('Please turn on Remote Control'))
      ).toHaveLength(2);
    });

    test('reopens neo-helper for the second ask when it exited during the wait', async () => {
      helpers();
      const sent: Array<[string, string]> = [];
      const send = inbox(sent, false);
      await runClaudeRemoteControlRequest(
        target,
        {
          ...deps(),
          sendInbox: async (sessionId: string, message: string) => {
            const outcome = await send(sessionId, message);
            if (message.startsWith('Please turn on Remote Control'))
              live = live.filter((session) => session.sessionId !== 'cli-rc');
            return outcome;
          },
        },
        new Map(),
        context
      );
      const reopened = spawned.filter(
        (call) =>
          call.args.includes('--desktop') &&
          call.args[call.args.indexOf('--resume') + 1] === 'cli-rc'
      );
      expect(reopened).toHaveLength(1);
      expect(
        sent.filter(([id, message]) => id === 'cli-rc' && message.startsWith('Please turn on'))
      ).toHaveLength(2);
    });

    test('does not wake the target again once it runs a turn outside Desktop', async () => {
      helpers();
      const sent: Array<[string, string]> = [];
      const send = inbox(sent, false);
      const outcome = await runClaudeRemoteControlRequest(
        target,
        {
          ...deps(),
          sendInbox: async (sessionId: string, message: string) => {
            if (message.startsWith('Please turn on Remote Control'))
              live = [
                ...live.filter((session) => session.sessionId !== 'cli-t1'),
                { sessionId: 'cli-t1', status: 'busy', name: 't1', pid: 3, owner: 'cli' },
              ];
            return send(sessionId, message);
          },
        },
        new Map(),
        context
      );
      expect(outcome).toMatchObject({
        ok: false,
        detail: expect.stringContaining('outside Claude Desktop'),
      });
      expect(sent.map(([id]) => id)).toEqual(['cli-wake', 'cli-rc']);
    });

    test('is refused while it runs a turn outside Desktop, and no helper is messaged', async () => {
      helpers();
      live.push({ sessionId: 'cli-t1', status: 'busy', name: 't1', pid: 3, owner: 'cli' });
      const sent: Array<[string, string]> = [];
      const outcome = await runClaudeRemoteControlRequest(
        target,
        { ...deps(), sendInbox: inbox(sent) },
        new Map(),
        context
      );
      expect(outcome).toMatchObject({
        ok: false,
        reason: 'not_delivered',
        detail: expect.stringContaining('outside Claude Desktop'),
      });
      expect(sent).toEqual([]);
    });

    test('once Desktop runs it, only neo-helper is asked', async () => {
      helpers();
      live.push({ sessionId: 'cli-t1', status: 'idle', name: 't1', pid: 3, owner: 'desktop' });
      const sent: Array<[string, string]> = [];
      await runClaudeRemoteControlRequest(
        target,
        { ...deps(), sendInbox: inbox(sent) },
        new Map(),
        context
      );
      expect(sent.map(([id]) => id)).toEqual(['cli-rc']);
    });

    test('a neo-helper whose conversation was compacted is replaced and archived', async () => {
      helpers();
      live.push({ sessionId: 'cli-t1', status: 'idle', name: 't1', pid: 3, owner: 'desktop' });
      const project = join(dir, 'projects/-Users-test');
      mkdirSync(project, { recursive: true });
      const summary = {
        type: 'user',
        isCompactSummary: true,
        message: { content: 'Archive only.' },
      };
      writeFileSync(join(project, 'cli-rc.jsonl'), `${JSON.stringify(summary)}\n`);
      const sent: Array<[string, string]> = [];
      const send = inbox(sent);
      const outcome = await runClaudeRemoteControlRequest(
        target,
        {
          ...deps(),
          sendInbox: (sessionId: string, message: string) =>
            sessionId === 'cli-rc'
              ? inbox([], false)(sessionId, message)
              : send(sessionId, message),
        },
        new Map(),
        context
      );
      expect(outcome).toEqual({ ok: true, value: { delivered: true } });
      const prepare = spawned.find((call) => call.args.includes('--session-id'))!.args;
      expect(prepare[prepare.indexOf('-n') + 1]).toBe('neo-helper');
      expect(sent.map(([id]) => id)).toEqual(['new-rc', 'new-rc']);
      expect(sent[0][1]).toContain('Please archive the Claude Code session local_rc');
      expect(sent[1][1]).toContain('Please turn on Remote Control for the Claude Code session');
    });

    test('a compacted desktop-wake is archived by neo-helper, not by its replacement', async () => {
      helpers();
      const project = join(dir, 'projects/-Users-test');
      mkdirSync(project, { recursive: true });
      writeFileSync(
        join(project, 'cli-wake.jsonl'),
        `${JSON.stringify({ type: 'user', isCompactSummary: true })}\n`
      );
      const sent: Array<[string, string]> = [];
      const send = inbox(sent);
      const outcome = await runClaudeRemoteControlRequest(
        target,
        {
          ...deps(),
          sendInbox: async (sessionId: string, message: string) => {
            if (message.startsWith('Please archive the Claude Code session local_wake')) {
              const file = join(dir, 'acct/scope', 'local_wake.json');
              write({
                ...JSON.parse(readFileSync(file, 'utf8')),
                isArchived: true,
                archiveSetAtMs: 1,
              });
              live = live.filter((session) => session.sessionId !== 'cli-wake');
            }
            if (sessionId === 'new-rc')
              live.push({
                sessionId: 'cli-t1',
                status: 'busy',
                name: 't1',
                pid: 9,
                owner: 'desktop',
              });
            return send(sessionId, message);
          },
        },
        new Map(),
        context
      );
      expect(outcome).toMatchObject({ ok: true });
      expect(sent.map(([id]) => id)).toEqual(['cli-rc', 'new-rc', 'cli-rc']);
      expect(sent[0][1]).toContain('Please archive the Claude Code session local_wake');
      expect(sent[1][1]).toContain('"session_id":"local_t1"');
      expect(sent.filter(([id]) => id === 'new-rc')).toHaveLength(1);
    });

    describe('when Claude Desktop has no free slot', () => {
      const now = 60 * 60_000;
      const held = { bridgeSessionIds: ['session_01Abc'], remoteControlUserEnabled: true };
      const full = (sessions: Record<string, Record<string, unknown>>) => {
        helpers();
        write(record('rc', { title: 'neo-helper', cwd: '/Users/test', ...held }));
        live.find((session) => session.sessionId === 'cli-wake')!.status = 'busy';
        for (const [id, fields] of Object.entries(sessions)) {
          write(record(id, { ...held, ...fields }));
          live.push({ sessionId: `cli-${id}`, status: 'idle', pid: 10, owner: 'desktop' });
        }
      };
      const freeing = (sent: Array<[string, string]>) => {
        const send = inbox(sent);
        return async (sessionId: string, message: string) => {
          const asked = /session (local_\w+)/.exec(message)?.[1];
          const current =
            asked && JSON.parse(readFileSync(join(dir, 'acct/scope', `${asked}.json`), 'utf8'));
          if (current && message.startsWith('Please archive')) {
            write({ ...current, isArchived: true, archiveSetAtMs: now });
            live = live.filter((session) => session.sessionId !== current.cliSessionId);
          }
          if (current && message.startsWith('Please turn off'))
            write({ ...current, remoteControlUserEnabled: false });
          return send(sessionId, message);
        };
      };
      const run = (
        sent: Array<[string, string]>,
        processCap: number,
        workers: Array<{ id: string; released: boolean; named: boolean }>
      ) =>
        runClaudeRemoteControlRequest(
          target,
          {
            ...deps(),
            now: () => now,
            processCap,
            slotWorkers: async () => workers,
            sendInbox: freeing(sent),
          },
          new Map(),
          context
        );

      test('archives a released HyperNeo worker before desktop-wake starts the target', async () => {
        full({ done: { lastActivityAt: 0 }, human: { lastActivityAt: 0 } });
        const sent: Array<[string, string]> = [];
        const outcome = await run(sent, 4, [{ id: 'local_done', released: true, named: false }]);
        expect(outcome).toMatchObject({ ok: true });
        expect(sent.map(([id]) => id)).toEqual(['cli-rc', 'cli-wake', 'cli-rc']);
        expect(sent[0][1]).toContain('Please archive the Claude Code session local_done');
      });

      test('turns Remote Control off on the longest-idle worker the human did not name or open', async () => {
        full({
          older: { lastActivityAt: 0 },
          newer: { lastActivityAt: now - 20 * 60_000 },
          named: { lastActivityAt: 0 },
          focused: { lastActivityAt: 0, lastFocusedAt: now - 60_000 },
          human: { lastActivityAt: 0 },
        });
        const sent: Array<[string, string]> = [];
        const workers = ['older', 'newer', 'named', 'focused'].map((id) => ({
          id: `local_${id}`,
          released: false,
          named: id === 'named',
        }));
        const outcome = await run(sent, 7, workers);
        expect(outcome).toMatchObject({ ok: true });
        expect(sent.map(([id]) => id)).toEqual(['cli-rc', 'cli-wake', 'cli-rc']);
        expect(sent[0][1]).toContain(
          'Please turn off Remote Control for the Claude Code session local_older'
        );
      });

      test('counts the slot a compacted neo-helper replacement needs', async () => {
        full({ done: { lastActivityAt: 0 } });
        const project = join(dir, 'projects/-Users-test');
        mkdirSync(project, { recursive: true });
        writeFileSync(
          join(project, 'cli-rc.jsonl'),
          `${JSON.stringify({ type: 'user', isCompactSummary: true })}\n`
        );
        const sent: Array<[string, string]> = [];
        let clock = now;
        const outcome = await runClaudeRemoteControlRequest(
          target,
          {
            ...deps(),
            now: () => clock,
            sleep: async (ms) => {
              clock += ms;
            },
            processCap: 4,
            slotWorkers: async () => [{ id: 'local_done', released: true, named: false }],
            sendInbox: freeing(sent),
          },
          new Map(),
          context
        );
        expect(outcome).toMatchObject({
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining('has no free slot'),
        });
        expect(sent).toEqual([]);
        expect(spawned).toEqual([]);
      });

      test('names the sessions holding the slots and touches nothing when none may be freed', async () => {
        full({ human: { lastActivityAt: 0 }, named: { lastActivityAt: 0 } });
        const sent: Array<[string, string]> = [];
        const outcome = await run(sent, 4, [{ id: 'local_named', released: true, named: true }]);
        expect(outcome).toMatchObject({
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining('human'),
        });
        expect(outcome).toMatchObject({ detail: expect.stringContaining('named') });
        expect(sent).toEqual([]);
      });

      test('refuses a target running a turn outside Desktop before freeing any slot', async () => {
        full({ done: { lastActivityAt: 0 } });
        live.push({ sessionId: 'cli-t1', status: 'busy', name: 't1', pid: 3, owner: 'cli' });
        const sent: Array<[string, string]> = [];
        const outcome = await run(sent, 3, [{ id: 'local_done', released: true, named: false }]);
        expect(outcome).toMatchObject({
          ok: false,
          detail: expect.stringContaining('outside Claude Desktop'),
        });
        expect(sent).toEqual([]);
      });

      test('a worker HyperNeo turned off to free a slot can have Remote Control on again', async () => {
        full({ older: { lastActivityAt: 0 } });
        const sent: Array<[string, string]> = [];
        const workers = [{ id: 'local_older', released: false, named: false }];
        const slotDeps: ClaudeDesktopAdapterDeps = {
          ...deps(),
          now: () => now,
          processCap: 3,
          slotWorkers: async () => workers,
          sendInbox: freeing(sent),
        };
        await runClaudeRemoteControlRequest(target, slotDeps, new Map(), context);
        expect(sent[0][1]).toContain(
          'Please turn off Remote Control for the Claude Code session local_older'
        );
        sent.length = 0;
        slotDeps.processCap = undefined;
        await runClaudeRemoteControlRequest(
          { sessionId: 'local_older', title: 'older' },
          slotDeps,
          new Map(),
          context
        );
        expect(sent.map(([, message]) => message)).toEqual([
          expect.stringContaining(
            'Please turn on Remote Control for the Claude Code session local_older'
          ),
        ]);
      });

      test('skips a planned worker that became busy before it is asked', async () => {
        full({ older: { lastActivityAt: 0 } });
        const sent: Array<[string, string]> = [];
        let probes = 0;
        await runClaudeRemoteControlRequest(
          target,
          {
            ...deps(),
            now: () => now,
            processCap: 3,
            slotWorkers: async () => [{ id: 'local_older', released: true, named: false }],
            sendInbox: freeing(sent),
            liveSessions: async () => {
              if (probes++ > 0)
                live = live.map((session) =>
                  session.sessionId === 'cli-older' ? { ...session, status: 'busy' } : session
                );
              return live;
            },
          },
          new Map(),
          context
        );
        expect(sent.map(([, message]) => message).join('\n')).not.toContain('local_older');
      });

      test('refuses a target that started a turn outside Desktop while a slot was freed', async () => {
        full({ older: { lastActivityAt: 0 } });
        const sent: Array<[string, string]> = [];
        const free = freeing(sent);
        const raced = await runClaudeRemoteControlRequest(
          target,
          {
            ...deps(),
            now: () => now,
            processCap: 3,
            slotWorkers: async () => [{ id: 'local_older', released: true, named: false }],
            sendInbox: async (sessionId: string, message: string) => {
              if (message.startsWith('Please archive'))
                live.push({
                  sessionId: 'cli-t1',
                  status: 'busy',
                  name: 't1',
                  pid: 3,
                  owner: 'cli',
                });
              return free(sessionId, message);
            },
          },
          new Map(),
          context
        );
        expect(raced).toMatchObject({
          ok: false,
          detail: expect.stringContaining('outside Claude Desktop'),
        });
        expect(sent.map(([id]) => id)).toEqual(['cli-rc']);
      });

      test('leaves every session alone while Desktop can still evict an idle one', async () => {
        full({ done: { lastActivityAt: 0, remoteControlUserEnabled: false } });
        const sent: Array<[string, string]> = [];
        await run(sent, 3, [{ id: 'local_done', released: true, named: false }]);
        expect(sent.map(([id]) => id)).toEqual(['cli-wake', 'cli-rc']);
      });
    });
  });

  test('refuses a session Desktop does not know without opening any helper', async () => {
    expect(await runClaudeRemoteControlRequest(target, deps(), new Map())).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(spawned).toEqual([]);
  });

  test('leaves a session that already has its Remote Control set alone', async () => {
    write(record('t1', { title: target.title, bridgeSessionIds: ['session_01Abc'] }));
    const outcome = await runClaudeRemoteControlRequest(target, deps(), new Map());
    expect(outcome).toEqual({ ok: true, value: { delivered: false } });
    expect(spawned).toEqual([]);
  });
});

describe('withClaudeRemoteControl', () => {
  const summary = {
    ref: { adapter: 'claude-desktop', id: 'local_t1' },
    title: 'Fix the parser',
  } as WorkSummary;

  test.each([false, true])(
    'keeps the requested place and receipt with status capability %s',
    async (hasStatus) => {
      const place = { machine: 'laptop', folder: '/project', name: 'Human project name' };
      const initial = { ...summary, place, status: 'queued', lastActivityAt: 1 };
      const adapter = {
        id: 'claude-desktop',
        capabilities: ['start'],
        find: async () => [],
        start: async () => ({ ok: true, value: initial }),
        ...(hasStatus
          ? {
              status: async () => ({
                ok: true,
                value: {
                  ...initial,
                  place: { ...place, folder: '/project/worktree', name: 'worktree' },
                  status: 'needs_you',
                  waitingFor: 'permission prompt',
                  permissionMode: 'acceptEdits',
                  lastActivityAt: 2,
                },
              }),
            }
          : {}),
      } as unknown as WorkAdapter;
      const wrapped = withClaudeRemoteControl(
        adapter,
        idleDeps,
        async () => ({ ok: true, value: { delivered: false } }),
        async () => ({
          ok: true,
          value: { delivered: true, receipt: { executionId: 'target', inputId: 'native-task' } },
        })
      );
      expect(await wrapped.start!({ message: 'Task' } as never, {} as never)).toMatchObject({
        ok: true,
        value: {
          place,
          receipt: { inputId: 'native-task' },
          ...(hasStatus
            ? {
                status: 'needs_you',
                waitingFor: 'permission prompt',
                permissionMode: 'acceptEdits',
              }
            : {}),
        },
      });
    }
  );

  test('leaves Remote Control off when a worker starts, until it is asked for', async () => {
    const asked: string[] = [];
    const adapter = {
      id: 'claude-desktop',
      capabilities: ['start'],
      find: async () => [],
      status: async () => ({ ok: true as const, value: summary }),
      start: async () => ({ ok: true as const, value: summary }),
    } as unknown as WorkAdapter;
    const wrapped = withClaudeRemoteControl(
      adapter,
      idleDeps,
      async (t) => {
        asked.push(t.sessionId);
        return { ok: true, value: { delivered: true } };
      },
      async () => ({ ok: true, value: { delivered: true } })
    );
    const started = await wrapped.start?.({} as never, {} as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(asked).toEqual([]);
    expect(started).toMatchObject({ ok: true, value: summary });
    expect(started?.ok && started.value.watchHint).toBeFalsy();
    await wrapped.remoteControl?.(summary.ref);
    expect(asked).toEqual(['local_t1']);
  });
});

describe('B1 native task delivery', () => {
  test('returns the real task receipt and actual permission wait after native delivery', async () => {
    const order: string[] = [];
    const summary = {
      ref: { adapter: 'claude-desktop', id: 'local_target' },
      title: 'Synthetic task',
      model: 'claude-opus-5-5',
      effort: 'medium',
      permissionMode: 'acceptEdits',
      status: 'queued',
    } as unknown as WorkSummary;
    const actual = { ...summary, status: 'needs_you', waitingFor: 'permission prompt' };
    const context = { from: 'session:origin', caller: { source: 'rpc' as const } };
    const adapter = {
      id: 'claude-desktop',
      capabilities: ['start'],
      find: async () => [],
      start: async () => {
        order.push('prepared-imported');
        return { ok: true, value: summary };
      },
      status: async () => ({ ok: true, value: actual }),
    } as unknown as WorkAdapter;
    const wrapped = withClaudeRemoteControl(
      adapter,
      idleDeps,
      async () => {
        order.push('rc-requested');
        return { ok: true, value: { delivered: true } };
      },
      async (target, message, _deps, deliveryContext) => {
        expect(deliveryContext).toEqual(context);
        expect(target.sessionId).toBe('local_target');
        expect(message).toContain('Exact actual task');
        expect(message).toContain('Agent: claude-opus-5-5 (effort: medium) via Claude');
        order.push('native-message');
        return {
          ok: true,
          value: { delivered: true, receipt: { executionId: 'target', inputId: 'task-input' } },
        };
      }
    );
    expect(
      await wrapped.start!({ message: 'Exact actual task', provenance: true } as never, context)
    ).toMatchObject({
      ok: true,
      value: {
        permissionMode: 'acceptEdits',
        status: 'needs_you',
        waitingFor: 'permission prompt',
        receipt: { inputId: 'task-input' },
      },
    });
    expect(order.slice(0, 2)).toEqual(['prepared-imported', 'native-message']);
  });

  test('a native wake refusal is not reported as a running task or retried headlessly', async () => {
    let rcRequests = 0;
    const adapter = {
      id: 'claude-desktop',
      capabilities: ['start'],
      find: async () => [],
      start: async () => ({
        ok: true,
        value: {
          ref: { adapter: 'claude-desktop', id: 'local_target' },
          link: 'claude://claude.ai/epitaxy/local_target',
          title: 'Synthetic task',
        },
      }),
    } as unknown as WorkAdapter;
    const wrapped = withClaudeRemoteControl(
      adapter,
      idleDeps,
      async () => {
        rcRequests++;
        return { ok: true, value: { delivered: true } };
      },
      async () => ({
        ok: false,
        reason: 'not_delivered',
        detail: 'desktop-wake is waiting for permission prompt',
      })
    );
    const result = await wrapped.start!({ message: 'Synthetic task' } as never, {} as never);
    expect(result).toMatchObject({
      ok: false,
      detail: expect.stringContaining('desktop-wake is waiting for permission prompt'),
    });
    expect(!result.ok && result.detail).toContain('claude://claude.ai/epitaxy/local_target');
    expect(!result.ok && result.detail).toContain(
      JSON.stringify({ adapter: 'claude-desktop', id: 'local_target' })
    );
    expect(!result.ok && result.detail).toContain('delivery may still arrive');
    expect(rcRequests).toBe(0);
  });
});
