import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLiveClaudeSessions } from '../../../../src/lib/drivers/claude-desktop-adapter';
import {
  claudeSessionOwner,
  raiseClaudeAppPrompts,
  readClaudeSessionOwner,
  requireClaudeCliOwner,
  requireClaudePeerOwner,
} from '../../../../src/lib/drivers/claude-session-owner';
import { spawnProcess, type SpawnFn } from '../../../../src/lib/runtime-spawn';

const live = { sessionId: 'session-a', pid: 123 };
const registration = {
  ...live,
  procStart: 'Thu Oct 15 15:18:31 2026',
  entrypoint: 'cli',
  version: '2.1.295',
};

describe('claudeSessionOwner', () => {
  test.each(['2.1.295', '2.1.299', '2.1.302', '2.2.0'])(
    'recognizes matched CLI and SDK registrations on any engine version %s',
    (version) => {
      for (const entrypoint of ['cli', 'sdk-cli', 'sdk-ts']) {
        expect(claudeSessionOwner(live, { ...registration, version, entrypoint })).toBe('cli');
      }
    }
  );

  test('Desktop ownership takes precedence even on a newer version', () => {
    expect(
      claudeSessionOwner(live, {
        ...registration,
        entrypoint: 'claude-desktop',
        version: 'future',
        hostSessionId: 'local_old-context',
      })
    ).toBe('desktop');
  });

  test.each([
    null,
    {},
    { ...registration, pid: 124 },
    { ...registration, sessionId: 'session-b' },
    { ...registration, procStart: undefined },
    { ...registration, entrypoint: undefined },
    { ...registration, entrypoint: 'claude-vscode' },
    { ...registration, entrypoint: 'future-owner' },
  ])('does not infer an owner from incomplete or conflicting evidence %j', (record) => {
    expect(claudeSessionOwner(live, record)).toBe('unknown');
  });

  test('a session ID without its live PID is insufficient', () => {
    expect(claudeSessionOwner({ sessionId: live.sessionId }, registration)).toBe('unknown');
  });
});

describe('requireClaudeCliOwner', () => {
  test('admits exactly one confirmed live CLI owner', () => {
    expect(requireClaudeCliOwner(live.sessionId, [{ ...live, owner: 'cli' }])).toEqual({
      value: { ...live, owner: 'cli' },
    });
  });

  test('Desktop ownership rejects CLI even with conflicting CLI evidence', () => {
    expect(
      requireClaudeCliOwner(live.sessionId, [
        { ...live, owner: 'cli' },
        { ...live, pid: 456, owner: 'desktop' },
      ])
    ).toMatchObject({
      reason: { reason: 'unsupported', detail: expect.stringContaining('Desktop') },
    });
  });

  test.each(
    [
      [],
      [{ ...live, owner: 'unknown' as const }],
      [live],
      [{ sessionId: live.sessionId, owner: 'cli' as const }],
      [{ ...live, sessionId: 'different', owner: 'cli' as const }],
      [
        { ...live, owner: 'cli' as const },
        { ...live, owner: 'cli' as const },
      ],
    ].map((sessions) => ({ sessions }))
  )('rejects unavailable, unknown or ambiguous ownership %j', ({ sessions }) => {
    expect(requireClaudeCliOwner(live.sessionId, sessions)).toMatchObject({
      reason: { reason: 'unreachable', detail: expect.stringContaining('will not resume') },
    });
  });
});

describe('requireClaudePeerOwner', () => {
  test.each(['cli', 'desktop'] as const)(
    'retains the unique %s owner for endpoint validation',
    (owner) => {
      expect(requireClaudePeerOwner(live.sessionId, [{ ...live, owner }])).toEqual({
        value: { ...live, owner },
      });
      expect(requireClaudePeerOwner(live.sessionId, [{ ...live, pid: 0, owner }])).toHaveProperty(
        'reason.reason',
        'unreachable'
      );
    }
  );

  test('refuses conflicting owners instead of choosing a known socket', () => {
    expect(
      requireClaudePeerOwner(live.sessionId, [
        { ...live, owner: 'cli' },
        { ...live, pid: 456, owner: 'desktop' },
      ])
    ).toHaveProperty('reason.reason', 'unreachable');
  });
});

describe('Claude session ownership discovery', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-owner-'));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('reads only the registration named by the live PID', async () => {
    writeFileSync(join(dir, '123.json'), JSON.stringify(registration));
    writeFileSync(join(dir, '456.json'), JSON.stringify({ ...registration, pid: 456 }));
    expect(await readClaudeSessionOwner(live, dir)).toEqual({ owner: 'cli' });
    expect(await readClaudeSessionOwner({ ...live, pid: 789 }, dir)).toEqual({ owner: 'unknown' });
  });

  test('reads when the process holding the session started', async () => {
    writeFileSync(join(dir, '123.json'), JSON.stringify({ ...registration, startedAt: 5000 }));
    expect(await readClaudeSessionOwner(live, dir)).toEqual({ owner: 'cli', startedAt: 5000 });
  });

  test.each([
    ['bg', { owner: 'cli' as const, jobId: '1a2b3c4d' }],
    ['interactive', { owner: 'cli' as const }],
  ])('names the job of a background session only: %s', async (kind, expected) => {
    const record = { ...registration, kind, jobId: '1a2b3c4d' };
    writeFileSync(join(dir, '123.json'), JSON.stringify(record));
    expect(await readClaudeSessionOwner(live, dir)).toEqual(expected);
  });

  test('fails closed on malformed or unreadable records', async () => {
    writeFileSync(join(dir, '123.json'), '{broken');
    expect(await readClaudeSessionOwner(live, dir)).toEqual({ owner: 'unknown' });
    rmSync(join(dir, '123.json'));
    mkdirSync(join(dir, '123.json'));
    expect(await readClaudeSessionOwner(live, dir)).toEqual({ owner: 'unknown' });
    expect(await readClaudeSessionOwner({ ...live, pid: -1 }, dir)).toEqual({ owner: 'unknown' });
  });

  test('live discovery joins ownership per session instead of per app', async () => {
    writeFileSync(join(dir, '123.json'), JSON.stringify(registration));
    writeFileSync(
      join(dir, '456.json'),
      JSON.stringify({
        ...registration,
        pid: 456,
        sessionId: 'desktop',
        entrypoint: 'claude-desktop',
      })
    );
    const sessions = [
      { ...live, status: 'busy' },
      { pid: 456, sessionId: 'desktop', status: 'idle' },
      { pid: 789, sessionId: 'unknown', status: 'waiting' },
    ];
    const spawn: SpawnFn = () => ({
      stdout: new Response(JSON.stringify(sessions)).body,
      stderr: null,
      exited: Promise.resolve(0),
      exitCode: 0,
      kill: () => {},
    });
    expect(await readLiveClaudeSessions(spawn, dir)).toEqual([
      { ...sessions[0], owner: 'cli' },
      { ...sessions[1], owner: 'desktop' },
      { ...sessions[2], owner: 'unknown' },
    ]);
  });

  test.each<[string, boolean | undefined, object]>([
    ['claude-desktop', true, { owner: 'desktop', spare: true }],
    ['claude-desktop', false, { owner: 'desktop' }],
    ['claude-desktop', undefined, { owner: 'desktop' }],
    ['sdk-cli', true, { owner: 'cli' }],
  ])(
    'live discovery reads an unstarted %s session (spare: %s)',
    async (entrypoint, spare, seen) => {
      writeFileSync(join(dir, '123.json'), JSON.stringify({ ...registration, entrypoint, spare }));
      const session = { ...live, status: 'idle' };
      const spawn: SpawnFn = () => ({
        stdout: new Response(JSON.stringify([session])).body,
        stderr: null,
        exited: Promise.resolve(0),
        exitCode: 0,
        kill: () => {},
      });
      expect(await readLiveClaudeSessions(spawn, dir)).toEqual([{ ...session, ...seen }]);
    }
  );

  describe('Desktop sessions opened but not started', () => {
    const self = process.pid;
    const startOf = (pid: number) =>
      spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
      }).stdout.trim();
    const register = (pid: number, changes: object = {}) =>
      writeFileSync(
        join(dir, `${pid}.json`),
        JSON.stringify({
          pid,
          sessionId: 'opened',
          procStart: startOf(self),
          entrypoint: 'claude-desktop',
          version: '2.1.341',
          status: 'idle',
          spare: true,
          ...changes,
        })
      );
    const opened = { sessionId: 'opened', status: 'idle', owner: 'desktop', spare: true } as const;
    const listing = (sessions: object[], commands: string[] = []): SpawnFn => {
      return (args, options) => {
        commands.push(args[0]);
        if (args[0] !== 'claude') return spawnProcess(args, options);
        return {
          stdout: new Response(JSON.stringify(sessions)).body,
          stderr: null,
          exited: Promise.resolve(0),
          exitCode: 0,
          kill: () => {},
        };
      };
    };

    test('count as open when claude agents leaves them out', async () => {
      register(self);
      expect(await readLiveClaudeSessions(listing([]), dir)).toEqual([{ ...opened, pid: self }]);
    });

    test('come before a running turn of the same session, so its status wins', async () => {
      register(self);
      const turn = { pid: 123, sessionId: 'opened', status: 'busy' };
      writeFileSync(join(dir, '123.json'), JSON.stringify({ ...registration, ...turn }));
      expect(await readLiveClaudeSessions(listing([turn]), dir)).toEqual([
        { ...opened, pid: self },
        { ...turn, owner: 'cli' },
      ]);
    });

    test('appear once when an older client still lists them', async () => {
      register(self);
      const listed = { pid: self, sessionId: 'opened', status: 'idle' };
      expect(await readLiveClaudeSessions(listing([listed]), dir)).toEqual([
        { ...opened, pid: self },
      ]);
    });

    test('do not count once their process ended', async () => {
      register(spawnSync('/usr/bin/true').pid);
      expect(await readLiveClaudeSessions(listing([]), dir)).toEqual([]);
    });

    test('do not count when another program now has their process id', async () => {
      register(self, { procStart: 'Thu Oct 15 15:18:31 2026' });
      expect(await readLiveClaudeSessions(listing([]), dir)).toEqual([]);
    });

    test.each([
      ['a started Desktop session', { spare: undefined }],
      ['a CLI spare', { entrypoint: 'sdk-cli' }],
    ])('leave %s to claude agents', async (_name, changes) => {
      register(self, changes);
      expect(await readLiveClaudeSessions(listing([]), dir)).toEqual([]);
    });

    test('are checked together by one process', async () => {
      const commands: string[] = [];
      register(self);
      register(process.ppid, { sessionId: 'second', procStart: startOf(process.ppid) });
      const sessions = await readLiveClaudeSessions(listing([], commands), dir);
      expect(sessions.map((session) => session.sessionId).sort()).toEqual(['opened', 'second']);
      expect(commands.sort()).toEqual(['/bin/ps', 'claude']);
    });
  });
});

describe('raiseClaudeAppPrompts', () => {
  const asked = { id: 'p1', sessionId: 'local_w', tool: 'Bash', at: 10_000 };
  const session = { hostSessionId: 'local_w', status: 'busy', startedAt: 5_000 };
  const raised = {
    status: 'waiting',
    prompt: { id: 'p1', since: 10_000, tool: 'Bash' },
    waitingFor: 'permission to use Bash',
  };

  test.each([
    ['raises a prompt on a busy session', session, raised],
    [
      'counts a prompt in the second the process started',
      { ...session, startedAt: 10_900 },
      raised,
    ],
    [
      'only names the tool of a prompt Claude Code already reports',
      { ...session, status: 'waiting', prompt: { since: 9_000 } },
      { prompt: { since: 9_000, tool: 'Bash' } },
    ],
    ['leaves an idle session', { ...session, status: 'idle' }, {}],
    ['leaves a prompt from before the process started', { ...session, startedAt: 11_000 }, {}],
    ['leaves another session', { ...session, hostSessionId: 'local_other' }, {}],
    ['leaves a session with no Desktop id', { ...session, hostSessionId: undefined }, {}],
  ])('%s', (_name, before, change) => {
    expect(raiseClaudeAppPrompts([before], [asked])).toEqual([{ ...before, ...change }]);
  });
});
