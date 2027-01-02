import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readClaudeCliStatus } from '../../../../src/lib/drivers/claude-cli-status';
import { createClaudeCodeAdapter } from '../../../../src/lib/drivers/claude-code-adapter';
import { readDriverSettlement } from '../../../../src/lib/neo/driver-work';
import type { SpawnFn } from '../../../../src/lib/runtime-spawn/types';
import { workerWorkEnvironment } from '../../../../src/lib/work-locations';

const SESSION = 'ea644d62-5fc4-4cd2-a449-601ab634fd49';
const context = { from: 'neo:test', caller: { source: 'rpc', role: 'user' } } as never;

function fakeClaude(
  options: {
    trusted?: boolean;
    listed?: Record<string, unknown>[];
    started?: string;
    agents?: string;
  } = {}
) {
  const calls: { args: string[]; cwd?: string }[] = [];
  let sessions: Record<string, unknown>[] = options.listed ?? [];
  const answer = (code: number, stdout: string, stderr = '') => ({
    stdout: new Response(stdout).body,
    stderr: new Response(stderr).body,
    exited: Promise.resolve(code),
    exitCode: code,
    kill() {},
  });
  const spawn: SpawnFn = (args, spawnOptions) => {
    calls.push({ args, cwd: spawnOptions?.cwd });
    const [, verb, id] = args;
    if (verb === '--bg') {
      if (options.trusted === false)
        return answer(1, '', 'Workspace not trusted. Run `claude` once and accept the prompt.');
      if (options.started !== undefined) return answer(0, options.started);
      sessions = [
        ...sessions,
        { id: 'ea644d62', kind: 'background', sessionId: SESSION, name: 'x', state: 'blocked' },
      ];
      return answer(0, 'Starting background service…\nbackgrounded · ea644d62 · Fix it\n');
    }
    if (verb === 'agents') return answer(0, options.agents ?? JSON.stringify(sessions));
    const found = sessions.find((session) => session.id === id);
    if (!found) return answer(1, '', `No session matching '${id}'`);
    if (verb === 'stop') {
      found.state = 'stopped';
      return answer(0, `stopped ${id}\n`);
    }
    sessions = sessions.filter((session) => session !== found);
    return answer(0, `removed ${id}\n`);
  };
  return { spawn, calls };
}

function adapterFor(spawn: SpawnFn) {
  return createClaudeCodeAdapter({
    machine: 'laptop',
    spawn,
    searchChats: async () => [],
    desktopSessions: async () => new Set(),
  });
}

describe('Claude Code background sessions', () => {
  let workers: string;
  let previousWorkerRoot: string | undefined;

  beforeEach(() => {
    workers = mkdtempSync(join(tmpdir(), 'claude-bg-workers-'));
    previousWorkerRoot = process.env.HYPERNEO_WORKER_ROOT;
    process.env.HYPERNEO_WORKER_ROOT = workers;
  });

  afterEach(() => {
    if (previousWorkerRoot === undefined) delete process.env.HYPERNEO_WORKER_ROOT;
    else process.env.HYPERNEO_WORKER_ROOT = previousWorkerRoot;
    rmSync(workers, { recursive: true, force: true });
  });

  test('start runs claude --bg in the folder and returns the full session id', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'claude-bg-'));
    try {
      const claude = fakeClaude();
      const adapter = adapterFor(claude.spawn);
      expect(adapter.capabilities).toEqual(expect.arrayContaining(['start', 'stop', 'archive']));
      const started = await adapter.start!(
        {
          place: { machine: 'laptop', name: 'repo', folder },
          title: 'Fix it',
          message: 'Fix the bug.',
          model: 'claude-opus-5-5',
          effort: 'high',
        },
        context
      );
      expect(started).toMatchObject({
        ok: true,
        value: {
          ref: { adapter: 'claude-code', id: SESSION },
          title: 'Fix it',
          place: { machine: 'laptop', folder },
          status: 'running',
        },
      });
      expect(claude.calls[0]).toEqual({
        args: [
          'claude',
          '--bg',
          '-n',
          'Fix it',
          '--remote-control',
          'Fix it',
          '--model',
          'claude-opus-5-5',
          '--effort',
          'high',
          '--settings',
          JSON.stringify({ env: workerWorkEnvironment(folder) }),
          '--',
          'Fix the bug.',
        ],
        cwd: folder,
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('the started worker settles with its final reply', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'claude-bg-'));
    try {
      const adapter = adapterFor(fakeClaude().spawn);
      const started = await adapter.start!(
        { place: { machine: 'laptop', name: 'repo', folder }, title: 'x', message: 'Look.' },
        context
      );
      if (!started.ok) throw new Error(started.detail);
      mkdirSync(join(folder, '-repo'));
      writeFileSync(
        join(folder, '-repo', `${SESSION}.jsonl`),
        [
          { type: 'user', uuid: 'first', message: { content: 'Look.' } },
          {
            type: 'assistant',
            uuid: 'reply',
            message: { content: [{ type: 'text', text: 'Found it.' }], stop_reason: 'end_turn' },
          },
          { type: 'user', uuid: 'later', message: { content: 'Thanks.' } },
        ]
          .map((entry) => JSON.stringify({ ...entry, timestamp: '2026-10-16T21:00:00.000Z' }))
          .join('\n')
      );
      const receipt = started.value.receipt;
      const status = await readClaudeCliStatus(started.value.ref, 0, receipt, {
        machine: 'laptop',
        projectsDir: folder,
        liveSessions: async () => [
          { sessionId: SESSION, pid: 1, owner: 'cli' as const, name: 'x', status: 'idle' },
        ],
        folder: async () => '/repo',
      });
      expect(
        readDriverSettlement(
          { updatedAt: 0 },
          { kind: 'completed', value: status },
          Date.now(),
          null,
          false,
          null,
          receipt
        )
      ).toEqual({ status: 'reported', report: 'Agent: Found it.' });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('start passes the requested permission mode to claude --bg and reports it', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'claude-bg-'));
    try {
      const claude = fakeClaude();
      const adapter = adapterFor(claude.spawn);
      expect(adapter.permissionModes).toEqual([
        'bypassPermissions',
        'auto',
        'acceptEdits',
        'default',
      ]);
      const started = await adapter.start!(
        {
          place: { machine: 'laptop', name: 'repo', folder },
          title: 'Fix it',
          message: 'Fix the bug.',
          permissionMode: 'acceptEdits',
        },
        context
      );
      expect(started).toMatchObject({ ok: true, value: { permissionMode: 'acceptEdits' } });
      expect(claude.calls[0].args).toEqual([
        'claude',
        '--bg',
        '-n',
        'Fix it',
        '--remote-control',
        'Fix it',
        '--permission-mode',
        'acceptEdits',
        '--settings',
        JSON.stringify({ env: workerWorkEnvironment(folder) }),
        '--',
        'Fix the bug.',
      ]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('a refused start reports what the CLI said', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'claude-bg-'));
    try {
      const adapter = adapterFor(fakeClaude({ trusted: false }).spawn);
      const started = await adapter.start!(
        { place: { machine: 'laptop', name: 'repo', folder }, title: 't', message: 'm' },
        context
      );
      expect(started).toMatchObject({ ok: false, reason: 'not_delivered', notSent: true });
      expect(started.ok ? '' : started.detail).toContain('Workspace not trusted');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('a start the CLI ran but did not confirm is not reported as unsent', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'claude-bg-'));
    try {
      const adapter = adapterFor(fakeClaude({ started: 'Something new\n' }).spawn);
      const started = await adapter.start!(
        { place: { machine: 'laptop', name: 'repo', folder }, title: 't', message: 'm' },
        context
      );
      expect(started).toMatchObject({ ok: false, reason: 'not_delivered' });
      expect(started).not.toHaveProperty('notSent');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('an unreadable session list is reported as unreachable', async () => {
    const claude = fakeClaude({ agents: 'Error: not JSON' });
    const stopped = await adapterFor(claude.spawn).stop!(
      { adapter: 'claude-code', id: SESSION },
      context
    );
    expect(stopped).toMatchObject({ ok: false, reason: 'unreachable', detail: 'Error: not JSON' });
  });

  test('stop drives claude stop once by the short id', async () => {
    const listed = [{ id: 'ea644d62', kind: 'background', sessionId: SESSION, state: 'blocked' }];
    const claude = fakeClaude({ listed });
    const adapter = adapterFor(claude.spawn);
    const ref = { adapter: 'claude-code', id: SESSION };
    expect(await adapter.stop!(ref, context)).toEqual({ ok: true, value: { stopped: true } });
    expect(await adapter.stop!(ref, context)).toEqual({ ok: true, value: { stopped: false } });
    expect(
      claude.calls.filter((call) => call.args[1] !== 'agents').map((call) => call.args)
    ).toEqual([['claude', 'stop', 'ea644d62']]);
  });

  test('a session in its own terminal cannot be stopped or archived from outside', async () => {
    const listed = [{ pid: 7, kind: 'interactive', sessionId: SESSION, status: 'idle' }];
    const claude = fakeClaude({ listed });
    const adapter = adapterFor(claude.spawn);
    const ref = { adapter: 'claude-code', id: SESSION };
    expect(await adapter.stop!(ref, context)).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(await adapter.archive!(ref, () => null)).toMatchObject({
      ok: false,
      reason: 'unsupported',
    });
    expect(claude.calls.every((call) => call.args[1] === 'agents')).toBe(true);
  });

  test('archive keeps the job when its transcript cannot be verified', async () => {
    const id = crypto.randomUUID();
    const listed = [{ id: id.slice(0, 8), kind: 'background', sessionId: id, state: 'stopped' }];
    const claude = fakeClaude({ listed });
    expect(
      await adapterFor(claude.spawn).archive!({ adapter: 'claude-code', id }, () => null)
    ).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(claude.calls.map((call) => call.args[1])).toEqual(['agents']);
  });

  test('archive honours the admission gate before touching the CLI', async () => {
    const claude = fakeClaude();
    const refused = { ok: false as const, reason: 'busy' as const, detail: 'held' };
    expect(
      await adapterFor(claude.spawn).archive!(
        { adapter: 'claude-code', id: SESSION },
        () => refused
      )
    ).toEqual(refused);
    expect(claude.calls).toEqual([]);
  });
});
