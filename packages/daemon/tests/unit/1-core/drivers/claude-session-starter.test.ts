import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ClaudeDesktopAdapterDeps,
  ClaudeLiveSession,
} from '../../../../src/lib/drivers/claude-desktop-adapter';
import { DESKTOP_STARTER_NOT_RUNNING, type Rejected } from '../../../../src/lib/drivers/types';
import { starterNotRunning } from '../../../../src/lib/drivers/claude-remote-control';
import { createClaudeSessionStarter } from '../../../../src/lib/drivers/claude-session-starter';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-session-starter-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture({ desktopStarts = true, desktopOpens = true, handoffExit = 0 } = {}) {
  const folder = join(dir, 'claude-desktop-starter');
  const settings = join(folder, '.claude', 'settings.local.json');
  const trigger = join(folder, 'start-request');
  const scope = join(dir, 'desktop', 'account', 'scope');
  for (const path of [scope, join(dir, '.claude')]) mkdirSync(path, { recursive: true });
  const live = new Map<string, ClaudeLiveSession>();
  const opened: string[] = [];
  const made: string[] = [];
  const dead = new Set<string>();
  const started: string[] = [];
  let now = 0;
  let fired = '';
  const hook = () => JSON.parse(readFileSync(settings, 'utf8')).hooks.FileChanged[0].hooks[0];
  const fire = () => {
    const request = existsSync(trigger) ? readFileSync(trigger, 'utf8') : '';
    if (request === fired) return;
    fired = request;
    const { type, server, tool, input } = hook();
    if (type !== 'mcp_tool') return;
    const id = input.session_id.replace('local_', '');
    started.push(`${server}.${tool} ${id}`);
    if (desktopStarts) live.set(id, { ...live.get(id)!, spare: undefined });
  };
  const addSpare = (id: string) =>
    live.set(id, {
      sessionId: id,
      owner: 'desktop',
      pid: 7,
      status: 'idle',
      name: id,
      spare: true,
    });
  const register = (id: string, lastActivityAt = now, isArchived = false) =>
    writeFileSync(
      join(scope, `local_${id}.json`),
      JSON.stringify({
        sessionId: `local_${id}`,
        cliSessionId: id,
        title: `desktop-starter-${id}`,
        cwd: folder,
        lastActivityAt,
        isArchived,
      })
    );
  const addDeadStarter = (id: string, lastActivityAt?: number) => {
    register(id, lastActivityAt);
    dead.add(id);
  };
  const deps: ClaudeDesktopAdapterDeps = {
    sessionsDir: join(dir, 'desktop'),
    projectsDir: join(dir, 'projects'),
    machine: 'synthetic',
    homeDir: dir,
    helperDir: join(dir, 'claude-desktop-helper'),
    liveSessions: async () => [...live.values()],
    folderExists: () => true,
    gitCheckout: async () => null,
    makeFolder: () => {},
    newId: () => crypto.randomUUID(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      fire();
    },
    spawn: (args) => {
      if (args.includes('--session-id')) made.push(args[args.indexOf('--session-id') + 1]!);
      if (args.includes('--desktop')) {
        const id = args[args.indexOf('--resume') + 1]!;
        opened.push(id);
        register(id);
        if (desktopOpens && !dead.has(id)) addSpare(id);
      }
      return {
        stdout: new Response('').body,
        stderr: new Response('').body,
        exited: Promise.resolve(args.includes('--desktop') ? handoffExit : 0),
        exitCode: args.includes('--desktop') ? handoffExit : 0,
        kill: () => {},
      };
    },
  };
  return { deps, addSpare, addDeadStarter, register, dead, live, opened, made, started, hook };
}

describe('createClaudeSessionStarter', () => {
  test('archive wakes a stopped starter itself and starts the helper through it', async () => {
    const f = fixture();
    f.register('old');
    f.addSpare('helper');
    const result = await createClaudeSessionStarter(f.deps)('helper', 'running-starter-only');
    expect(result).toHaveProperty('value');
    expect(f.opened).toEqual(['old']);
    expect(f.made).toEqual([]);
    expect(f.started).toEqual(['ccd_session_mgmt.send_message helper']);
  });

  test('a failed handoff of a stopped starter keeps its error and counts as no starter running', async () => {
    const f = fixture({ handoffExit: 1 });
    f.register('old');
    const result = await createClaudeSessionStarter(f.deps)('helper', 'running-starter-only');
    const { reason } = result as { reason: Rejected & { [starterNotRunning]?: true } };
    expect(reason.reason).toBe('not_delivered');
    expect(reason.detail.startsWith(DESKTOP_STARTER_NOT_RUNNING)).toBe(true);
    expect(reason.detail).toContain('Desktop handoff failed');
    expect(reason[starterNotRunning]).toBe(true);
  });

  test('a starter running outside Desktop is refused at once as no starter running', async () => {
    const f = fixture();
    f.register('outside');
    f.live.set('outside', {
      sessionId: 'outside',
      owner: 'cli',
      pid: 9,
      status: 'idle',
      name: 'outside',
    });
    const result = await createClaudeSessionStarter(f.deps)('helper', 'running-starter-only');
    const { reason } = result as { reason: Rejected & { [starterNotRunning]?: true } };
    expect(reason.reason).toBe('not_delivered');
    expect(reason.detail.startsWith(DESKTOP_STARTER_NOT_RUNNING)).toBe(true);
    expect(f.started).toEqual([]);
    expect(f.opened).toEqual([]);
  });

  test('archive refuses at once when Desktop will not wake the stopped starter', async () => {
    const f = fixture();
    f.addDeadStarter('old');
    const result = await createClaudeSessionStarter(f.deps)('helper', 'running-starter-only');
    expect(result).toMatchObject({ reason: { reason: 'not_delivered' } });
    expect(
      (result as { reason: Rejected & { [starterNotRunning]?: true } }).reason[starterNotRunning]
    ).toBe(true);
    expect(f.made).toEqual([]);
    expect(f.started).toEqual([]);
  });

  test('a starter Desktop holds as an idle spare still runs the start hook', async () => {
    const f = fixture();
    f.register('idle');
    f.addSpare('idle');
    f.addSpare('helper');
    const result = await createClaudeSessionStarter(f.deps)('helper', 'running-starter-only');
    expect(result).toHaveProperty('value');
    expect(f.opened).toEqual([]);
    expect(f.started).toEqual(['ccd_session_mgmt.send_message helper']);
  });

  test('starts each session once through one reused starter and leaves its hook off', async () => {
    const f = fixture();
    const start = createClaudeSessionStarter(f.deps);
    f.addSpare('first');
    f.addSpare('second');
    const results = await Promise.all([start('first'), start('second'), start('first')]);
    for (const result of results) expect(result).toHaveProperty('value');
    expect(f.started).toEqual([
      'ccd_session_mgmt.send_message first',
      'ccd_session_mgmt.send_message second',
    ]);
    expect(f.opened).toHaveLength(1);
    expect(f.hook().type).toBe('command');
  });

  const stopped = {
    reason: {
      ok: false,
      reason: 'not_delivered',
      detail:
        'Open the HyperNeo starter in Claude Desktop and send it one word, then tap Open again.',
    },
  };

  test.each([['running-starter-only' as const], [undefined]])(
    'makes no new starter while an unarchived one is stopped, with policy %s',
    async (policy) => {
      const f = fixture();
      f.addDeadStarter('dead');
      f.addSpare('first');
      const start = createClaudeSessionStarter(f.deps);
      for (let attempt = 0; attempt < 3; attempt++)
        expect(await start('first', policy)).toMatchObject(stopped);
      expect(f.made).toEqual([]);
      expect(f.started).toEqual([]);
    }
  );

  test.each([['running-starter-only' as const], [undefined]])(
    'makes exactly one new starter after the starter is archived, with policy %s',
    async (policy) => {
      const f = fixture({ desktopOpens: false });
      f.register('archived', 0, true);
      f.addSpare('first');
      const start = createClaudeSessionStarter(f.deps);
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await start('first', policy);
        expect(result).toMatchObject(stopped);
        expect(
          (result as { reason: Rejected & { [starterNotRunning]?: true } }).reason[
            starterNotRunning
          ]
        ).toBe(true);
      }
      expect(f.made).toHaveLength(1);
      expect(f.opened[0]).toBe(f.made[0]);
      expect(f.started).toEqual([]);
    }
  );

  test.each([['running-starter-only' as const], [undefined]])(
    'replaces a starter archived right after it was made, with policy %s',
    async (policy) => {
      const f = fixture({ desktopOpens: false });
      f.addSpare('first');
      const start = createClaudeSessionStarter(f.deps);
      expect(await start('first', policy)).toMatchObject(stopped);
      f.register(f.made[0]!, 0, true);
      for (let attempt = 0; attempt < 2; attempt++)
        expect(await start('first', policy)).toMatchObject(stopped);
      expect(f.made).toHaveLength(2);
    }
  );

  test('says so and leaves its hook off when Desktop does not start the session', async () => {
    const f = fixture({ desktopStarts: false });
    const start = createClaudeSessionStarter(f.deps);
    f.addSpare('first');
    expect(await start('first')).toMatchObject({
      reason: { ok: false, reason: 'not_delivered', detail: expect.stringContaining('in time') },
    });
    expect(f.started).toHaveLength(1);
    expect(f.hook().type).toBe('command');
  });

  test.each([
    [
      'a deny rule',
      '{"permissions":{"deny":["mcp__ccd_session_mgmt__send_message"]}}',
      'deny rule',
    ],
    ['an ask rule', '{"permissions":{"ask":["mcp__ccd_session_mgmt"]}}', 'ask rule'],
    ['settings it cannot read', '{', 'could not read'],
  ])('asks Desktop for nothing under %s', async (_label, settings, detail) => {
    const f = fixture();
    const start = createClaudeSessionStarter(f.deps);
    writeFileSync(join(dir, '.claude', 'settings.json'), settings);
    f.addSpare('first');
    expect(await start('first')).toMatchObject({
      reason: { ok: false, detail: expect.stringContaining(detail) },
    });
    expect(f.opened).toEqual([]);
    expect(f.started).toEqual([]);
  });
});
