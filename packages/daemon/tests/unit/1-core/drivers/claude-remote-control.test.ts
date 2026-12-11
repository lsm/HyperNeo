import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import {
  createClaudeDesktopAdapter,
  type ClaudeDesktopAdapterDeps,
} from '../../../../src/lib/drivers/claude-desktop-adapter';
import {
  awaitAppArchive,
  findRcToggle,
  desktopHelperTitle,
  openCurrentDesktopHelper,
  runClaudeHelperArchive,
  runClaudeHelperUnarchive,
  requireDisconnectedTarget,
  runClaudeDesktopWake,
  runClaudeRemoteControlEnsure,
  runClaudeRemoteControlRequest,
  withClaudeRemoteControl,
} from '../../../../src/lib/drivers/claude-remote-control';
import type { WorkAdapter, WorkSummary } from '../../../../src/lib/drivers/types';
import { CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF } from '@hyperneo/prompts';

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

const HELPER_TOOLS = [
  'archive_session',
  'get_session',
  'send_message',
  'set_remote_control',
  'unarchive_session',
].map((name) => `mcp__ccd_session_mgmt__${name}`);

const target = { sessionId: 'local_t1', title: 'Fix the parser' };
const idleDeps = {
  liveSessions: async () => [],
  sleep: async () => {},
  now: () => 0,
} as unknown as ClaudeDesktopAdapterDeps;

describe('findRcToggle', () => {
  test('prefers a live current helper, then the newest, and skips archived or other sessions', () => {
    const records = [
      record('old', { title: desktopHelperTitle('cli-old'), lastActivityAt: 9 }),
      record('live', { title: desktopHelperTitle('cli-live'), lastActivityAt: 1 }),
      record('gone', {
        title: desktopHelperTitle('cli-gone'),
        isArchived: true,
        lastActivityAt: 99,
      }),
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
    expect('reason' in requireDisconnectedTarget({ ...target, title: 'neo-helper' }, [])).toBe(
      true
    );
  });
});

describe('runClaudeRemoteControlRequest, openCurrentDesktopHelper and runClaudeDesktopWake', () => {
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
    let clock = 0;
    return {
      sessionsDir: dir,
      projectsDir: join(dir, 'projects'),
      machine: 'laptop',
      liveSessions: async () => live,
      folderExists: () => true,
      makeFolder: () => {},
      homeDir: '/Users/test',
      helperDir: join(dir, 'helper'),
      gitCheckout: async () => null,
      newId: () => 'new-rc',
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      spawn: (args, options) => {
        spawned.push({ args, cwd: options?.cwd });
        const id = args[args.indexOf('--resume') + 1];
        const imported = existsSync(
          join(dir, 'acct/scope', `local_${id.replace(/^cli-/, '')}.json`)
        );
        if (args.includes('--desktop') && !imported) {
          if (id === 'new-rc')
            write({
              ...record(id),
              cliSessionId: id,
              title: desktopHelperTitle(id),
              cwd: '/Users/test',
              permissionMode: 'acceptEdits',
            });
          live.push({
            sessionId: args[args.indexOf('--resume') + 1],
            status: 'idle',
            name: desktopHelperTitle(id),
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

  test('a quit Desktop still reports Remote Control on and skips the request', async () => {
    write(
      record('t1', {
        remoteControlUserEnabled: true,
        bridgeSessionIds: ['session_01Old', 'session_01Stale'],
      })
    );
    const driverDeps = deps();
    const adapter = createClaudeDesktopAdapter(driverDeps);
    expect(
      await adapter.status?.({ adapter: 'claude-desktop', id: target.sessionId })
    ).toMatchObject({
      ok: true,
      value: { remoteControl: true, remoteLink: 'https://claude.ai/code/session_01Stale' },
    });
    expect(await runClaudeRemoteControlRequest(target, driverDeps, new Map())).toEqual({
      ok: true,
      value: { delivered: false },
    });
    expect(spawned).toEqual([]);
  });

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
    mkdirSync(join(dir, 'projects/-Users-test'), { recursive: true });
    writeFileSync(
      join(dir, 'projects/-Users-test/cli-t1.jsonl'),
      JSON.stringify({ type: 'user', sessionId: 'cli-t1', permissionMode: 'auto' }) + '\n'
    );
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
    write(record('rc', { title: desktopHelperTitle('cli-rc'), cwd: '/Users/test' }));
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

  test('reports a failed auto relay after opening the helper in Desktop', async () => {
    write(record('rc', { title: desktopHelperTitle('cli-rc'), cwd: '/Users/test' }));
    write(record('t1'));
    live = [{ sessionId: 'cli-t1', status: 'idle', pid: 9, owner: 'desktop' as const }];
    const outcome = await runClaudeRemoteControlRequest(target, deps(), new Map());
    expect(outcome).toMatchObject({ ok: false, reason: 'not_delivered' });
    expect(spawned[0].args[spawned[0].args.indexOf('--resume') + 1]).toBe('cli-rc');
    expect(relayed()).toContain('Please turn on Remote Control');
  });

  test('creates and opens the helper with its current brief when none exists', async () => {
    write(record('t1'));
    live = [{ sessionId: 'cli-t1', status: 'idle', pid: 9, owner: 'desktop' as const }];
    await runClaudeRemoteControlRequest(target, deps(), new Map());
    const prepare = spawned.find((call) => call.args.includes('--session-id'))!.args;
    expect(prepare[prepare.indexOf('-n') + 1]).toBe(desktopHelperTitle('new-rc'));
    expect(prepare.at(-1)).toBe(CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF);
    expect(prepare.at(-1)).toContain('archive_session');
    const opened = spawned.find((call) => call.args.includes('--desktop'))!.args;
    expect(opened[opened.indexOf('--resume') + 1]).toBe('new-rc');
    expect(relayed()).toContain('Please turn on Remote Control');
  });

  function helperTranscript() {
    write(record('rc', { title: desktopHelperTitle('cli-rc'), cwd: '/Users/test' }));
    live = [
      {
        sessionId: 'cli-rc',
        pid: 1,
        name: desktopHelperTitle('cli-rc'),
        owner: 'desktop',
        status: 'idle',
      },
    ];
    const project = join(dir, 'projects/-Users-test');
    mkdirSync(project, { recursive: true });
    const transcript = join(project, 'cli-rc.jsonl');
    writeFileSync(transcript, '');
    return transcript;
  }

  test('confirms archive when the app record changes after helper delivery', async () => {
    const transcript = helperTranscript();
    write(record('t1'));
    let now = 0;
    const base = deps();
    const result = await runClaudeHelperArchive(target, {
      ...base,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        if (now >= 6_000) write(record('t1', { isArchived: true, archiveSetAtMs: now }));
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
        }
        return child;
      },
    });
    expect(result).toEqual({ ok: true, value: { archived: true } });
    expect(relayed()).toContain('Please archive the Claude Code session local_t1 (Fix the parser)');
  });

  test.each([
    ['waits for the open app record', false],
    ['refuses an archived app record after the request', true],
  ] as const)('asks the helper to unarchive and %s', async (_label, stillArchived) => {
    const transcript = helperTranscript();
    write(record('t1', { isArchived: true, archiveSetAtMs: 1 }));
    let now = 1;
    let asked = 0;
    const base = deps();
    const result = await runClaudeHelperUnarchive(target, {
      ...base,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        if (asked && !stillArchived && now >= asked + 4_000)
          write(record('t1', { isArchived: false, archiveSetAtMs: 1 }));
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
          asked = now;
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

  test('asks the helper again only after ten minutes, and right away after a failed send', async () => {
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

  describe('when Claude Desktop cannot open a new helper', () => {
    function fullDesktop(transcript: string) {
      let now = 0;
      const base = deps();
      return {
        ...base,
        now: () => now,
        sleep: async (ms: number) => {
          now += ms;
        },
        spawn: ((args, options) => {
          const child = base.spawn(args, options);
          live = live.filter((session) => session.sessionId !== 'new-rc');
          if (args.includes('HyperNeo relay')) {
            appendFileSync(
              transcript,
              JSON.stringify({
                type: 'user',
                uuid: `request-${now}`,
                message: {
                  content: `<cross-session-message>${args.at(-1)}</cross-session-message>`,
                },
              }) + '\n'
            );
            const id = /archive the Claude Code session local_(\w+)/.exec(args.at(-1)!)?.[1];
            if (id) write(record(id, { isArchived: true, archiveSetAtMs: 1 }));
            else
              appendFileSync(
                transcript,
                `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn' } })}\n`
              );
          }
          return child;
        }) as ClaudeDesktopAdapterDeps['spawn'],
      };
    }
    const imports = () => spawned.filter((call) => call.args.includes('--desktop')).length;
    const archived = { ok: true as const, value: { archived: true as const } };

    test('archives through a live helper that has Remote Control on, also while cooling down', async () => {
      const desktop = fullDesktop(helperTranscript());
      write(
        record('rc', {
          title: desktopHelperTitle('cli-rc'),
          cwd: '/Users/test',
          remoteControlUserEnabled: true,
        })
      );
      for (const id of ['t1', 't2']) {
        write(record(id));
        expect(
          await runClaudeHelperArchive({ sessionId: `local_${id}`, title: id }, desktop)
        ).toEqual(archived);
      }
      expect(imports()).toBe(1);
    });

    const relays = () =>
      spawned
        .filter((call) => call.args.includes('HyperNeo relay'))
        .map((call) => call.args.at(-1)!);
    const compactSummary = `${JSON.stringify({ type: 'user', isCompactSummary: true })}\n`;
    const pin = (id: string, title: string, lastActivityAt: number) =>
      write(
        record(id, { title, cwd: '/Users/test', remoteControlUserEnabled: true, lastActivityAt })
      );

    test('briefs a compacted live helper again before it archives', async () => {
      const transcript = helperTranscript();
      writeFileSync(transcript, compactSummary);
      pin('rc', desktopHelperTitle('cli-rc'), 1);
      write(record('t1'));
      expect(await runClaudeHelperArchive(target, fullDesktop(transcript))).toEqual(archived);
      expect(relays()).toEqual([
        expect.stringContaining(CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF),
        expect.stringContaining('Please archive the Claude Code session local_t1'),
      ]);
    });

    test('prefers a current live helper over a newer outdated one', async () => {
      const desktop = fullDesktop(helperTranscript());
      pin('rc', desktopHelperTitle('cli-rc'), 1);
      pin('old', 'desktop-helper-000000000000-cli-old', 9);
      live.push({ ...live[0], sessionId: 'cli-old', name: 'desktop-helper-000000000000-cli-old' });
      write(record('t1'));
      expect(await runClaudeHelperArchive(target, desktop)).toEqual(archived);
      expect(relays()).toEqual([expect.stringContaining(desktopHelperTitle('cli-rc'))]);
    });

    test('archives through a live helper that failed an earlier request', async () => {
      const desktop = fullDesktop(helperTranscript());
      write(record('t1'));
      await openCurrentDesktopHelper(desktop, 'local_rc');
      expect(await runClaudeHelperArchive(target, desktop)).toEqual(archived);
    });

    test.each([
      ['waits on a prompt', { status: 'waiting' }],
      ['runs outside Desktop', { owner: 'cli' as const }],
    ])('sends nothing to a helper that %s', async (_label, state) => {
      const desktop = fullDesktop(helperTranscript());
      write(record('t1'));
      await openCurrentDesktopHelper(desktop, 'local_rc');
      Object.assign(live[0], state);
      expect(await runClaudeHelperArchive(target, desktop)).toMatchObject({
        ok: false,
        detail: expect.stringContaining('could not open its helper recently'),
      });
      expect(relayed()).toBeUndefined();
    });
  });

  test('never asks the helper to archive itself', async () => {
    const result = await runClaudeHelperArchive(
      { sessionId: 'local_helper', title: desktopHelperTitle('helper') },
      deps()
    );
    expect(result).toEqual({
      ok: false,
      reason: 'unsupported',
      detail: 'Claude Desktop helper never archives itself.',
    });
    expect(spawned).toHaveLength(0);
  });

  test('times out without touching an app record that lacks an archive timestamp', async () => {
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
    expect(now).toBe(30_000);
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
    const first = openCurrentDesktopHelper(shared);
    const second = openCurrentDesktopHelper(shared);
    await vi.waitFor(() =>
      expect(spawned.some((call) => call.args.includes('--session-id'))).toBe(true)
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    finish(0);
    const results = await Promise.all([first, second]);
    expect(results.every((result) => 'value' in result)).toBe(true);
    expect(spawned.filter((call) => call.args.includes('--session-id'))).toHaveLength(1);
    expect(spawned.filter((call) => call.args.includes('--desktop'))).toHaveLength(1);
    expect(await openCurrentDesktopHelper(shared)).toMatchObject({
      value: { record: { sessionId: 'local_new-rc' } },
    });
    expect(spawned.filter((call) => call.args.includes('--session-id'))).toHaveLength(1);
  });

  test('a fresh helper is prepared in auto mode when no mode is configured', async () => {
    await openCurrentDesktopHelper(deps());
    const prepare = spawned[0].args;
    expect(prepare[prepare.indexOf('--permission-mode') + 1]).toBe('auto');
  });

  test('a fresh helper gets its own folder with the allow rules before it starts', async () => {
    const base = deps();
    const allowed: unknown[] = [];
    await openCurrentDesktopHelper({
      ...base,
      spawn: (args, options) => {
        if (args.includes('--session-id'))
          allowed.push(
            JSON.parse(readFileSync(join(options!.cwd!, '.claude/settings.local.json'), 'utf8'))
              .permissions.allow
          );
        return base.spawn(args, options);
      },
    });
    expect(spawned[0].cwd).toBe(join(dir, 'helper'));
    expect(allowed).toEqual([[...HELPER_TOOLS]]);
  });

  test('reusing a live helper restores a missing rule', async () => {
    helperTranscript();
    const shared = deps();
    const rules = join(dir, 'helper/.claude/settings.local.json');
    await openCurrentDesktopHelper(shared);
    writeFileSync(rules, JSON.stringify({ permissions: { allow: HELPER_TOOLS.slice(1) } }));
    expect(await openCurrentDesktopHelper(shared)).toMatchObject({
      value: { record: { sessionId: 'local_rc' } },
    });
    expect(JSON.parse(readFileSync(rules, 'utf8')).permissions.allow.sort()).toEqual(
      [...HELPER_TOOLS].sort()
    );
    expect(spawned).toEqual([]);
  });

  test('reports a rule it may not override once and still opens the helper', async () => {
    helperTranscript();
    mkdirSync(join(dir, 'helper/.claude'), { recursive: true });
    writeFileSync(
      join(dir, 'helper/.claude/settings.local.json'),
      JSON.stringify({ permissions: { deny: ['mcp__ccd_session_mgmt__archive_session'] } })
    );
    const reports: string[] = [];
    const shared = {
      ...deps(),
      helperBlocked: async (_id: string, detail: string) => {
        reports.push(detail);
      },
    };
    for (let i = 0; i < 2; i++)
      expect(await openCurrentDesktopHelper(shared)).toMatchObject({
        value: { record: { sessionId: 'local_rc' } },
      });
    expect(reports).toEqual([
      expect.stringContaining('deny rule for mcp__ccd_session_mgmt__archive_session'),
    ]);
  });

  test('replaces a helper made before it had its own folder and archives it', async () => {
    const version = createHash('sha256')
      .update(CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF)
      .digest('hex')
      .slice(0, 12);
    const title = `desktop-helper-${version}-cli-old`;
    write(record('old', { title, cwd: '/Users/test' }));
    live = [{ sessionId: 'cli-old', status: 'idle', name: title, pid: 1, owner: 'desktop' }];
    expect(await openCurrentDesktopHelper(deps())).toMatchObject({
      value: { record: { sessionId: 'local_new-rc' } },
    });
    expect(relayed()).toContain('Please archive the Claude Code session local_old');
  });

  test('a stuck helper from the old folder is never asked again and gives way once a slot is free', async () => {
    const title = `desktop-helper-${'0'.repeat(12)}-cli-old`;
    write(record('old', { title, cwd: '/Users/test' }));
    write(record('t1'));
    live = [{ sessionId: 'cli-old', status: 'waiting', name: title, pid: 1, owner: 'desktop' }];
    const base = deps();
    const asked = () =>
      spawned
        .filter((call) => call.args.includes('HyperNeo relay'))
        .map((call) => /session named "([^"]+)"/.exec(call.args.at(-1)!)?.[1]);
    let full = true;
    const shared: ClaudeDesktopAdapterDeps = {
      ...base,
      processCap: 1,
      spawn: (args, options) => {
        const before = [...live];
        const child = base.spawn(args, options);
        if (full) live = before;
        return child;
      },
    };
    expect(await runClaudeHelperArchive(target, shared)).toMatchObject({
      ok: false,
      reason: 'not_delivered',
    });
    expect(asked()).toEqual([]);

    full = false;
    shared.processCap = 2;
    await shared.sleep(10 * 60_000);
    await runClaudeHelperArchive(target, shared);
    expect(asked()).toContain(desktopHelperTitle('new-rc'));
    expect(asked()).not.toContain(title);
    expect(spawned.filter((call) => call.args.includes('--session-id'))).toHaveLength(1);
  });

  test('a helper stopped on a prompt is reported with the tool it waits on', async () => {
    const transcript = helperTranscript();
    const name = 'mcp__ccd_session_mgmt__archive_session';
    const call = { content: [{ type: 'tool_use', id: 'call', name }] };
    writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: call })}\n`);
    Object.assign(live[0], { status: 'waiting', waitingFor: 'permission prompt' });
    const reports: string[] = [];
    const result = await openCurrentDesktopHelper({
      ...deps(),
      helperBlocked: async (_id, detail) => {
        reports.push(detail);
      },
    });
    expect(result).toMatchObject({
      reason: {
        reason: 'not_delivered',
        detail: expect.stringContaining('waiting for permission prompt'),
      },
    });
    await vi.waitFor(() =>
      expect(reports).toEqual([expect.stringContaining(`waiting for permission prompt (${name})`)])
    );
  });

  test('stopped helpers give way to one new helper in a single call and are archived', async () => {
    for (const id of ['old', 'older'])
      write(record(id, { title: desktopHelperTitle(`cli-${id}`), cwd: '/Users/test' }));
    expect(await openCurrentDesktopHelper({ ...deps(), processCap: 6 })).toMatchObject({
      value: { record: { sessionId: 'local_new-rc' } },
    });
    expect(spawned.filter((call) => call.args.includes('--session-id'))).toHaveLength(1);
    const imports = spawned.filter((call) => call.args.includes('--desktop'));
    expect(imports.map(({ args }) => args[args.indexOf('--resume') + 1])).toEqual(['new-rc']);
    const asked = spawned
      .filter((call) => call.args.includes('HyperNeo relay'))
      .map((call) => /archive the Claude Code session (\w+)/.exec(call.args.at(-1)!)?.[1]);
    expect(asked.sort()).toEqual(['local_old', 'local_older']);
  });

  test('a helper prepared with the current brief is reused', async () => {
    const current = record('cur', { title: desktopHelperTitle('cli-cur'), cwd: '/Users/test' });
    write(current);
    const project = join(dir, 'projects/-Users-test');
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, 'cli-cur.jsonl'),
      `${JSON.stringify({ type: 'user', message: { content: CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF } })}\n`
    );
    live = [
      {
        sessionId: 'cli-cur',
        status: 'idle',
        name: desktopHelperTitle('cli-cur'),
        pid: 1,
        owner: 'desktop',
      },
    ];
    const result = await openCurrentDesktopHelper(deps());
    expect(result).toMatchObject({ value: { record: { sessionId: 'local_cur' } } });
    expect(spawned).toEqual([]);
  });

  test('a compaction written after the transcript shrank is still found', async () => {
    const old = record('old', { title: desktopHelperTitle('cli-old'), cwd: '/Users/test' });
    write(old);
    const project = join(dir, 'projects/-Users-test');
    mkdirSync(project, { recursive: true });
    const transcript = join(project, 'cli-old.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', pad: 'x'.repeat(4000) })}\n`);
    const shared = deps();
    const context = { from: 'session:neo', caller: { source: 'internal' as const } };
    expect(await openCurrentDesktopHelper(shared, undefined, context)).toMatchObject({
      value: { record: { sessionId: 'local_old' } },
    });
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', isCompactSummary: true })}\n`);
    spawned.length = 0;
    const result = await openCurrentDesktopHelper(shared, undefined, context);
    expect(result).toMatchObject({ value: { record: { sessionId: 'local_new-rc' } } });
  });

  test('a dead helper is reused without leaking replacement records', async () => {
    const title = desktopHelperTitle('cli-old');
    write(record('old', { title, cwd: '/Users/test' }));
    let now = 0;
    const base = deps();
    const result = await openCurrentDesktopHelper({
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
    });
    expect(result).toMatchObject({
      reason: {
        ok: false,
        reason: 'not_delivered',
        detail: expect.stringContaining(`Claude Code Desktop did not open ${title}.`),
      },
    });
    expect(spawned.filter((call) => call.args.includes('--session-id'))).toHaveLength(0);
    expect(spawned.filter((call) => call.args.includes('--desktop'))).toHaveLength(1);
  });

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
    expect(await openCurrentDesktopHelper(openDeps)).toMatchObject({
      reason: { reason: 'not_delivered', detail: expect.stringContaining('did not open') },
    });
    expect(created()).toHaveLength(1);
    expect(imports()).toHaveLength(1);
    expect(await openCurrentDesktopHelper(openDeps)).toMatchObject({
      reason: { reason: 'not_delivered', detail: expect.stringContaining('after ten minutes') },
    });
    expect(imports()).toHaveLength(1);
    now += 10 * 60_000;
    await openCurrentDesktopHelper(openDeps);
    expect(created()).toHaveLength(1);
    expect(imports()).toHaveLength(2);
    const id = created()[0].args[created()[0].args.indexOf('--session-id') + 1];
    expect(imports()[1].args[imports()[1].args.indexOf('--resume') + 1]).toBe(id);
  });

  test('a helper Desktop will not open while it has a free slot is replaced after ten minutes', async () => {
    write(record('old', { title: desktopHelperTitle('cli-old'), cwd: '/Users/test' }));
    let now = 0;
    const base = deps();
    const openDeps: ClaudeDesktopAdapterDeps = {
      ...base,
      processCap: 6,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      spawn: (args, options) => {
        const child = base.spawn(args, options);
        live = live.filter((session) => session.sessionId !== 'cli-old');
        return child;
      },
    };
    expect(await openCurrentDesktopHelper(openDeps)).toMatchObject({
      reason: { reason: 'not_delivered' },
    });
    now += 10 * 60_000;
    expect(await openCurrentDesktopHelper(openDeps)).toMatchObject({
      value: { record: { sessionId: 'local_new-rc' } },
    });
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
      write(record('rc', { title: desktopHelperTitle('cli-rc'), cwd: '/Users/test' }));
      live = [
        {
          sessionId: 'cli-rc',
          status: 'idle',
          name: desktopHelperTitle('cli-rc'),
          pid: 1,
          owner: 'desktop',
        },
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
        if (message.includes('<native_forward_request>'))
          live.push({ sessionId: 'cli-t1', status: 'busy', name: 't1', pid: 9, owner: 'desktop' });
        return {
          ok: true as const,
          value: { delivered: false, receipt: { executionId: sessionId, inputId } },
        };
      };

    test('uses the same helper to wake the target and toggle Remote Control', async () => {
      helpers();
      const sent: Array<[string, string]> = [];
      const outcome = await runClaudeRemoteControlRequest(
        target,
        { ...deps(), sendInbox: inbox(sent) },
        new Map(),
        context
      );
      expect(outcome).toMatchObject({ ok: true });
      expect(sent.map(([id]) => id)).toEqual(['cli-rc', 'cli-rc']);
      expect(sent[0][1]).toContain('"session_id":"local_t1"');
      expect(sent[1][1]).toContain('Please turn on Remote Control for the Claude Code session');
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

    test('reopens the helper for the second ask when it exited during the wait', async () => {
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
      expect(sent.map(([id]) => id)).toEqual(['cli-rc', 'cli-rc']);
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

    test('once Desktop runs it, the helper only toggles Remote Control', async () => {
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

    test('a helper whose conversation was compacted is replaced and archived', async () => {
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
      expect(prepare[prepare.indexOf('-n') + 1]).toBe(desktopHelperTitle('new-rc'));
      expect(sent.map(([id]) => id)).toEqual(['new-rc', 'new-rc']);
      expect(sent[0][1]).toContain('Please archive the Claude Code session local_rc');
      expect(sent[1][1]).toContain('Please turn on Remote Control for the Claude Code session');
    });

    describe('when Claude Desktop has no free slot', () => {
      const now = 60 * 60_000;
      const held = { bridgeSessionIds: ['session_01Abc'] };
      const turnedOn = { lastActivityAt: 0, remoteControlUserEnabled: true };
      const project = () => join(dir, 'projects/-Users-test');
      const full = (sessions: Record<string, Record<string, unknown>>) => {
        helpers();
        live.find((session) => session.sessionId === 'cli-rc')!.status = 'busy';
        mkdirSync(project(), { recursive: true });
        for (const [id, fields] of Object.entries(sessions)) {
          write(record(id, { cwd: '/Users/test', ...held, ...fields }));
          live.push({ sessionId: `cli-${id}`, status: 'idle', pid: 10, owner: 'desktop' });
          writeFileSync(
            join(project(), `cli-${id}.jsonl`),
            `${JSON.stringify({
              type: 'user',
              timestamp: new Date(1).toISOString(),
              entrypoint: 'sdk-cli',
              message: { content: 'Worker task' },
            })}\n`
          );
        }
      };
      const compact = () => {
        const path = join(project(), 'cli-rc.jsonl');
        writeFileSync(path, `${JSON.stringify({ type: 'user', isCompactSummary: true })}\n`);
        return path;
      };
      const reply = (path: string, message: string, inputId: string, split = false) => {
        const entries: Record<string, unknown>[] = [
          { type: 'user', uuid: inputId, message: { content: message } },
        ];
        if (message === CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF) {
          if (split)
            entries.push({
              type: 'assistant',
              message: {
                content: [{ type: 'thinking', thinking: 'Reviewed.' }],
                stop_reason: 'end_turn',
              },
            });
          entries.push({
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: split ? 'ready.' : 'ready' }],
              stop_reason: 'end_turn',
            },
          });
        } else if (message.includes('mcp__ccd_session_mgmt__get_session')) {
          entries.push(
            {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: 'native',
                    name: 'mcp__ccd_session_mgmt__get_session',
                    input: { session_id: target.sessionId },
                  },
                ],
                stop_reason: 'tool_use',
              },
            },
            {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'native',
                    content: '{"remoteControlActive":true}',
                  },
                ],
              },
            },
            { type: 'assistant', message: { stop_reason: 'end_turn' } }
          );
        }
        const final =
          split && message === CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF ? entries.pop() : null;
        appendFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
        return final ? () => appendFileSync(path, `${JSON.stringify(final)}\n`) : undefined;
      };
      const freeing = (sent: Array<[string, string]>) => {
        const send = inbox(sent);
        return async (sessionId: string, message: string) => {
          if (message === CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF) {
            sent.push([sessionId, message]);
            const inputId = `input-${sent.length}`;
            reply(join(project(), `${sessionId}.jsonl`), message, inputId);
            return {
              ok: true as const,
              value: { delivered: true, receipt: { executionId: sessionId, inputId } },
            };
          }
          const asked = /session (local_\w+)/.exec(message)?.[1];
          const current =
            asked && JSON.parse(readFileSync(join(dir, 'acct/scope', `${asked}.json`), 'utf8'));
          if (current && message.startsWith('Please archive')) {
            write({ ...current, isArchived: true, archiveSetAtMs: now });
            live = live.filter((session) => session.sessionId !== current.cliSessionId);
          }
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

      test('archives a released HyperNeo worker before the helper starts the target', async () => {
        full({ done: { lastActivityAt: 0 }, human: { lastActivityAt: 0 } });
        const sent: Array<[string, string]> = [];
        const outcome = await run(sent, 3, [{ id: 'local_done', released: true, named: false }]);
        expect(outcome).toMatchObject({ ok: true });
        expect(sent.map(([id]) => id)).toEqual(['cli-rc', 'cli-rc', 'cli-rc']);
        expect(sent[0][1]).toContain('Please archive the Claude Code session local_done');
      });

      test('skips a finished worker whose Remote Control is on and frees another one', async () => {
        full({ kept: turnedOn, done: { lastActivityAt: 1 } });
        const sent: Array<[string, string]> = [];
        const outcome = await run(sent, 3, [
          { id: 'local_kept', released: true, named: false },
          { id: 'local_done', released: true, named: false },
        ]);
        expect(outcome).toEqual({ ok: true, value: { delivered: true } });
        const asked = sent.map(([, message]) => message).join('\n');
        expect(asked).toContain('Please archive the Claude Code session local_done');
        expect(asked).not.toContain('local_kept');
        expect(asked).not.toContain('turn off');
      });

      test('names the finished workers a person can close when only those are left', async () => {
        full({ kept: turnedOn, human: turnedOn });
        const sent: Array<[string, string]> = [];
        const workers = [{ id: 'local_kept', released: true, named: false }];
        const outcome = await run(sent, 3, workers);
        expect(outcome).toMatchObject({
          ok: false,
          detail: expect.stringContaining(
            'Finished workers with Remote Control on, which only you can close: kept.'
          ),
        });
        expect(sent).toEqual([]);
      });

      test('reports no free slot when all linked workers still have work', async () => {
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
        const outcome = await run(sent, 6, workers);
        expect(outcome).toMatchObject({
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining('has no free slot'),
        });
        expect(sent).toEqual([]);
      });

      test('re-briefs the compacted helper before archiving a released worker to open a stopped target', async () => {
        full({ done: { lastActivityAt: 0 } });
        compact();
        const sent: Array<[string, string]> = [];
        const outcome = await run(sent, 2, [{ id: 'local_done', released: true, named: false }]);
        expect(outcome).toEqual({ ok: true, value: { delivered: true } });
        expect(sent).toEqual([
          ['cli-rc', CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF],
          ['cli-rc', expect.stringContaining('Please archive the Claude Code session local_done')],
          ['cli-rc', expect.stringContaining('<native_forward_request>')],
          ['cli-rc', expect.stringContaining('Please turn on Remote Control')],
        ]);
        expect(spawned).toEqual([]);
      });

      test('uses the last free slot for the stopped target instead of a replacement helper', async () => {
        full({ human: { lastActivityAt: 0 } });
        compact();
        const sent: Array<[string, string]> = [];
        expect(await run(sent, 3, [])).toEqual({ ok: true, value: { delivered: true } });
        expect(spawned).toEqual([]);
        expect(sent.map(([id]) => id)).toEqual(['cli-rc', 'cli-rc', 'cli-rc']);
      });

      test.each([false, true])(
        'checks a live link after a replacement stays stopped (split reply: %s)',
        async (split) => {
          full({ t1: { lastActivityAt: 0 } });
          const path = compact();
          const sent: string[] = [];
          const base = deps();
          let finishReply: (() => void) | undefined;
          const driver: ClaudeDesktopAdapterDeps = {
            ...base,
            processCap: 3,
            spawn: (args, options) => {
              const child = base.spawn(args, options);
              live = live.filter(({ sessionId }) => sessionId !== 'new-rc');
              return child;
            },
            sleep: async (ms) => {
              await base.sleep(ms);
              finishReply?.();
              finishReply = undefined;
            },
            sendInbox: async (sessionId: string, message: string) => {
              expect(sessionId).toBe('cli-rc');
              sent.push(message);
              const inputId = `input-${sent.length}`;
              if (message !== CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF)
                expect(finishReply).toBeUndefined();
              finishReply = reply(path, message, inputId, split);
              return {
                ok: true as const,
                value: { delivered: true, receipt: { executionId: sessionId, inputId } },
              };
            },
          };
          const follow = () => runClaudeRemoteControlEnsure(target, driver, new Map(), context);
          const initial = await follow();
          const result = split ? await follow() : initial;
          expect(result).toEqual({
            state: 'on',
            url: 'https://claude.ai/code/session_01Abc',
            delivered: false,
          });
          expect(sent.slice(-2)).toEqual([
            CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
            expect.stringContaining('mcp__ccd_session_mgmt__get_session'),
          ]);
          expect(spawned.filter(({ args }) => args.includes('--desktop'))).toHaveLength(1);
        }
      );

      test('names the sessions holding the slots and touches nothing when none may be freed', async () => {
        full({ human: { lastActivityAt: 0 }, named: { lastActivityAt: 0 } });
        const sent: Array<[string, string]> = [];
        const outcome = await run(sent, 3, [{ id: 'local_named', released: true, named: true }]);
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

      test('skips a planned worker that became busy before it is asked', async () => {
        full({ older: { lastActivityAt: 0 } });
        const sent: Array<[string, string]> = [];
        let probes = 0;
        await runClaudeRemoteControlRequest(
          target,
          {
            ...deps(),
            now: () => now,
            processCap: 2,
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
            processCap: 2,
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
        expect(sent.map(([id]) => id)).toEqual(['cli-rc', 'cli-rc']);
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
    const started = await wrapped.start?.(
      {
        place: { machine: 'laptop', folder: '/project', name: 'Project' },
        title: summary.title,
        message: 'Fix the parser.',
      },
      { from: 'session:origin', caller: { source: 'rpc' } }
    );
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
      async (target, message, deps, deliveryContext) => {
        expect(deliveryContext).toEqual(context);
        expect(target.sessionId).toBe('local_target');
        expect(await deps.startedIdentity?.(target.sessionId)).toEqual({
          model: 'claude-opus-5-5',
          effort: 'high',
        });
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
      await wrapped.start!(
        {
          message: 'Exact actual task',
          provenance: true,
          model: 'claude-opus-5-5',
          effort: 'high',
        } as never,
        context
      )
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
