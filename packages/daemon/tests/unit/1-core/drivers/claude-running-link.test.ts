import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  reuseLiveSessions,
  type ClaudeDesktopAdapterDeps,
  type ClaudeLiveSession,
} from '../../../../src/lib/drivers/claude-desktop-adapter';
import { runClaudeRemoteControlEnsure } from '../../../../src/lib/drivers/claude-remote-control';
import {
  claudeRunningLink,
  readClaudeRunningLink,
} from '../../../../src/lib/drivers/claude-running-link';
import { driveClaudeTurn } from '../../../../src/lib/drivers/claude-worker-turn';
import { spawnProcess } from '../../../../src/lib/runtime-spawn';

const START = 'Thu Dec  3 15:18:31 2026';
const session = { sessionId: 'cli-t1', pid: 123 };
const registration = {
  ...session,
  procStart: START,
  entrypoint: 'claude-desktop',
  version: '2.1.302',
  bridgeSessionId: 'session_01Running',
};
const link = 'https://claude.ai/code/session_01Running';

describe('claudeRunningLink', () => {
  test('answers with the link the running Desktop process recorded', () => {
    expect(claudeRunningLink(session, registration, `${START}\n`)).toBe(link);
  });

  test('answers with the link a Claude Code process in the background recorded', () => {
    expect(claudeRunningLink(session, { ...registration, entrypoint: 'cli' }, START)).toBe(link);
  });

  test.each([
    ['the process is gone', registration, ''],
    ['the process id was reused', registration, 'Thu Dec  3 15:18:32 2026'],
    ['Remote Control is off', { ...registration, bridgeSessionId: undefined }, START],
    ['the link id is malformed', { ...registration, bridgeSessionId: 'cse_1/../x' }, START],
    ['the record is missing', null, START],
    ['the record names another session', { ...registration, sessionId: 'cli-other' }, START],
    ['an unknown program owns the process', { ...registration, entrypoint: 'other' }, START],
  ])('has no link when %s', (_, record, startedAt) => {
    expect(claudeRunningLink(session, record, startedAt)).toBeUndefined();
  });
});

describe('runClaudeRemoteControlEnsure with a running process', () => {
  const target = { sessionId: 'local_t1', title: 'Fix the parser' };
  let dir: string;
  let child: ChildProcess;
  let live: ClaudeLiveSession[];
  let helperAsked: boolean;
  let listFails: boolean;
  let readers: ReturnType<typeof reuseLiveSessions>;

  const register = (fields: Record<string, unknown> = {}) => {
    const procStart = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    writeFileSync(
      join(dir, 'registrations', `${child.pid}.json`),
      JSON.stringify({ ...registration, pid: child.pid, procStart, ...fields })
    );
  };
  const record = (fields: Record<string, unknown> = {}) =>
    writeFileSync(
      join(dir, 'desktop/acct/scope/local_t1.json'),
      JSON.stringify({
        ...target,
        cliSessionId: session.sessionId,
        remoteControlUserEnabled: true,
        bridgeSessionIds: ['session_01Old'],
        ...fields,
      })
    );
  const driver = (spawn?: ClaudeDesktopAdapterDeps['spawn']) => {
    const deps = {
      sessionsDir: join(dir, 'desktop'),
      projectsDir: join(dir, 'projects'),
      homeDir: dir,
      helperDir: join(dir, 'helper'),
      liveSessions: readers.fresh,
      liveSessionsCurrent: readers.current,
      runningLink: (running) =>
        readClaudeRunningLink(running, join(dir, 'registrations'), spawnProcess),
      newId: () => 'new-helper',
      now: () => 0,
      sleep: async () => {},
      folderExists: () => true,
      spawn:
        spawn ??
        (() => {
          helperAsked = true;
          throw new Error('The full check needs a helper');
        }),
    } as Partial<ClaudeDesktopAdapterDeps> as ClaudeDesktopAdapterDeps;
    return deps;
  };
  const follow = (spawn?: ClaudeDesktopAdapterDeps['spawn']) =>
    runClaudeRemoteControlEnsure(target, driver(spawn), new Map());

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-running-link-'));
    mkdirSync(join(dir, 'desktop/acct/scope'), { recursive: true });
    mkdirSync(join(dir, 'registrations'));
    child = spawn('sleep', ['60'], { stdio: 'ignore' });
    live = [{ sessionId: session.sessionId, pid: child.pid, owner: 'desktop', status: 'idle' }];
    helperAsked = false;
    listFails = false;
    readers = reuseLiveSessions(
      async () => {
        if (listFails) throw new Error('claude agents --json exited with 1.');
        return live;
      },
      () => 0
    );
    record();
  });

  afterEach(() => {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  test('a second Open joins the one still running', async () => {
    const deps = driver();
    const answer = Promise.withResolvers<string>();
    let reads = 0;
    deps.runningLink = () => {
      reads += 1;
      return answer.promise;
    };
    const open = () => runClaudeRemoteControlEnsure(target, deps, new Map());
    const both = Promise.all([open(), open()]);
    answer.resolve(link);
    const [first, second] = await both;
    expect(first).toEqual({ state: 'on', url: link, delivered: false });
    expect(second).toBe(first);
    expect(reads).toBe(1);
  });

  const workerTurn = (answer: (id: string) => object) => {
    live = [{ sessionId: session.sessionId, pid: child.pid, owner: 'cli', status: 'busy' }];
    register({ entrypoint: 'sdk-cli', bridgeSessionId: undefined });
    const exited = Promise.withResolvers<number>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const writer = output.writable.getWriter();
    void driveClaudeTurn(session.sessionId, 'Go on', {
      stdin: {
        write: (line) => {
          const entry = JSON.parse(String(line));
          if (entry.type !== 'control_request') return;
          expect(entry.request).toEqual({
            subtype: 'remote_control',
            enabled: true,
            name: target.title,
          });
          const response = { request_id: entry.request_id, ...answer(entry.request_id) };
          void writer.write(
            new TextEncoder().encode(`${JSON.stringify({ type: 'control_response', response })}\n`)
          );
        },
        end: () => {},
      },
      stdout: output.readable,
      exited: exited.promise,
    });
    return () => exited.resolve(0);
  };

  test('switches Remote Control on inside a worker turn HyperNeo is running', async () => {
    const stop = workerTurn(() => {
      register({ entrypoint: 'sdk-cli' });
      return {};
    });
    expect(await follow()).toEqual({ state: 'on', url: link, delivered: false });
    expect(helperAsked).toBe(false);
    stop();
  });

  test('says why Claude refused to switch Remote Control on inside a worker turn', async () => {
    const stop = workerTurn(() => ({ error: 'Sign in again.' }));
    expect(await follow()).toMatchObject({
      ok: false,
      detail: expect.stringContaining('Sign in again.'),
    });
    stop();
  });

  test('returns its link without asking the Desktop helper', async () => {
    register();
    expect(await follow()).toEqual({ state: 'on', url: link, delivered: false });
    expect(helperAsked).toBe(false);
  });

  const ran = (code: number, stdout = '') =>
    ({
      stdout: new Response(stdout).body,
      stderr: new Response('').body,
      exited: Promise.resolve(code),
      kill: () => {},
    }) as ReturnType<ClaudeDesktopAdapterDeps['spawn']>;
  const backgroundStart = (jobs: unknown[], started: string[][]) =>
    ((args, options) => {
      started.push(args);
      if (args[1] === 'agents') return ran(0, JSON.stringify(jobs));
      if (args[1] === 'rm') return ran(0);
      expect(options?.cwd).toBe(dir);
      register({ entrypoint: 'cli' });
      live = [{ sessionId: session.sessionId, pid: child.pid, owner: 'cli', status: 'idle' }];
      return ran(0, `backgrounded · ${session.sessionId}`);
    }) as ClaudeDesktopAdapterDeps['spawn'];

  test('starts a session Desktop stopped in the background and answers its link', async () => {
    live = [];
    record({ cwd: dir, permissionMode: 'acceptEdits' });
    const started: string[][] = [];
    const outcome = await follow(backgroundStart([], started));
    expect(outcome).toEqual({ state: 'on', url: link, delivered: false });
    expect(started).toEqual([
      ['claude', 'agents', '--json', '--all'],
      [
        'claude',
        '--bg',
        '--resume',
        session.sessionId,
        '--remote-control',
        target.title,
        '--permission-mode',
        'acceptEdits',
      ],
    ]);
  });

  test('Open resumes in the background when only an idle Desktop spare remains', async () => {
    live[0].spare = true;
    record({ cwd: dir });
    const started: string[][] = [];
    expect(await follow(backgroundStart([], started))).toEqual({
      state: 'on',
      url: link,
      delivered: false,
    });
    expect(started.map((args) => args[1])).toEqual(['agents', '--bg']);
  });

  test('Open refuses to resume from a cached empty list after a failed probe', async () => {
    live = [];
    await readers.fresh();
    listFails = true;
    record({ cwd: dir });
    expect(await follow()).toMatchObject({ ok: false });
    expect(helperAsked).toBe(false);
  });

  test('removes a stopped background job first so Remote Control and the mode apply', async () => {
    live = [];
    record({ cwd: dir, permissionMode: 'bypassPermissions' });
    const started: string[][] = [];
    const jobs = [
      { id: 'cli-t1', sessionId: session.sessionId, kind: 'background', state: 'stopped' },
    ];
    expect(await follow(backgroundStart(jobs, started))).toEqual({
      state: 'on',
      url: link,
      delivered: false,
    });
    expect(started.slice(1)).toEqual([
      ['claude', 'rm', 'cli-t1'],
      [
        'claude',
        '--bg',
        '--resume',
        session.sessionId,
        '--remote-control',
        target.title,
        '--permission-mode',
        'bypassPermissions',
      ],
    ]);
  });

  test('continues a listed running background job without flags instead of a copy', async () => {
    live = [];
    record({ cwd: dir });
    const started: string[][] = [];
    const jobs = [{ id: 'cli-t1', sessionId: session.sessionId, kind: 'background' }];
    await follow(backgroundStart(jobs, started));
    expect(started.at(-1)).toEqual(['claude', '--bg', '--resume', session.sessionId]);
  });

  test('starts in the worktree, not the repository it came from', async () => {
    live = [];
    record({ cwd: dir, originCwd: join(dir, 'missing-origin') });
    const started: string[][] = [];
    expect(await follow(backgroundStart([], started))).toMatchObject({ state: 'on' });
  });

  test('answers the link of a session already running in the background', async () => {
    live = [{ sessionId: session.sessionId, pid: child.pid, owner: 'cli', status: 'idle' }];
    register({ entrypoint: 'cli' });
    expect(await follow()).toEqual({ state: 'on', url: link, delivered: false });
    expect(helperAsked).toBe(false);
  });

  test('removes a copy Claude Code started instead of the session itself', async () => {
    live = [];
    record({ cwd: dir });
    const started: string[][] = [];
    const outcome = await follow((args) => {
      started.push(args);
      return ran(0, args[1] === 'agents' ? '[]' : args[1] === '--bg' ? 'backgrounded · copy1' : '');
    });
    expect(outcome).toMatchObject({ ok: false, reason: 'busy' });
    expect(started.slice(-2)).toEqual([
      ['claude', 'stop', 'copy1'],
      ['claude', 'rm', 'copy1'],
    ]);
  });

  test('removes a background start that gives no link so a later Open can retry', async () => {
    live = [];
    record({ cwd: dir });
    const started: string[][] = [];
    const outcome = await follow((args) => {
      started.push(args);
      return ran(0, args[1] === 'agents' ? '[]' : `backgrounded · ${session.sessionId}`);
    });
    expect(outcome).toMatchObject({ ok: false, detail: expect.stringContaining('no link') });
    expect(started.slice(-2)).toEqual([
      ['claude', 'stop', session.sessionId],
      ['claude', 'rm', session.sessionId],
    ]);
  });

  test('reports a copy it could not remove', async () => {
    live = [];
    record({ cwd: dir });
    const outcome = await follow((args) =>
      args[1] === 'stop'
        ? ran(1)
        : ran(0, args[1] === 'agents' ? '[]' : args[1] === '--bg' ? 'backgrounded · copy1' : '')
    );
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      detail: expect.stringContaining('claude stop copy1'),
    });
  });

  test('leaves a start that gave no link running once it is working', async () => {
    live = [];
    record({ cwd: dir });
    const started: string[][] = [];
    const outcome = await follow((args) => {
      started.push(args);
      if (args[1] === '--bg')
        live = [{ sessionId: session.sessionId, pid: child.pid, owner: 'cli', status: 'busy' }];
      return ran(0, args[1] === 'agents' ? '[]' : `backgrounded · ${session.sessionId}`);
    });
    expect(outcome).toMatchObject({ ok: false, detail: expect.stringContaining('left running') });
    expect(started.some((args) => args[1] === 'stop' || args[1] === 'rm')).toBe(false);
  });

  test('still removes the start when live sessions cannot be listed', async () => {
    live = [];
    record({ cwd: dir });
    const started: string[][] = [];
    const outcome = await follow((args) => {
      started.push(args);
      if (args[1] === '--bg') listFails = true;
      return ran(0, args[1] === 'agents' ? '[]' : `backgrounded · ${session.sessionId}`);
    });
    expect(outcome).toMatchObject({ ok: false, detail: expect.stringContaining('no link') });
    expect(started.slice(-2).map((args) => args[1])).toEqual(['stop', 'rm']);
  });

  test('reports a background start that gives no link', async () => {
    live = [];
    record({ cwd: dir });
    const outcome = await follow((args) => ran(args[1] === 'agents' ? 0 : 1, '[]'));
    expect(outcome).toMatchObject({ ok: false, detail: expect.stringContaining('exit 1') });
  });

  test('runs the full check once the process has exited, even if it is still listed', async () => {
    register();
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    expect(await follow()).toMatchObject({ ok: false });
    expect(helperAsked).toBe(true);
  });

  test('runs the full check when the running process records no link', async () => {
    register({ bridgeSessionId: undefined });
    expect(await follow()).toMatchObject({ ok: false });
    expect(helperAsked).toBe(true);
  });

  test('runs the full check when the running process has no record', async () => {
    expect(await follow()).toMatchObject({ ok: false });
    expect(helperAsked).toBe(true);
  });

  test('never answers from the record when a second process runs the same session', async () => {
    register();
    live.push({ ...live[0], pid: 1, owner: 'cli' });
    expect(await follow()).toMatchObject({ ok: false });
  });

  test('changes nothing when the live sessions could not be listed again', async () => {
    register();
    await readers.fresh();
    listFails = true;
    expect(await readers.fresh()).toEqual(live);
    expect(await follow()).toMatchObject({ ok: false });
    expect(helperAsked).toBe(false);
  });

  test('opens a session whose Remote Control was switched off earlier', async () => {
    register();
    record({ remoteControlUserEnabled: false });
    expect(await follow()).toEqual({ state: 'on', url: link, delivered: false });
    expect(helperAsked).toBe(false);
  });
});
