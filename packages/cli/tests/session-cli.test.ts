import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import {
  planSessionCommand,
  resolveSender,
  runSessionCommand,
  takeSendFrom,
} from '../src/session-cli';

describe('hyperneo send, question and build', () => {
  test('send --kind submits a structured report without inspecting the text', () => {
    expect(
      planSessionCommand(['send', 'neo:root', '--kind', 'blocked', 'Ordinary words.'], 'worker')
    ).toEqual({
      value: {
        name: 'message.send',
        input: { to: 'neo:root', text: 'Ordinary words.', kind: 'blocked' },
      },
    });
    expect(
      planSessionCommand(['send', 'neo:root', '--kind', 'progress', 'Done.'], 'worker')
    ).toHaveProperty('reason');
  });
  test('a misplaced --kind flag fails instead of silently becoming report text', () => {
    expect(
      planSessionCommand(['send', 'neo:root', 'PR merged', '--kind', 'done'], 'worker')
    ).toHaveProperty('reason');
  });
  test('send --check submits a verdict and named steps with the report text', () => {
    expect(
      planSessionCommand(
        ['send', 'neo:root', '--check', 'pass', '--steps', 'a,b', 'Checked.'],
        'worker'
      )
    ).toEqual({
      value: {
        name: 'message.send',
        input: {
          to: 'neo:root',
          text: 'Checked.',
          check: { verdict: 'pass', stepIds: ['a', 'b'] },
        },
      },
    });
    for (const args of [
      ['--check', 'unknown', '--steps', 'a', 'Checked.'],
      ['--check', 'fail', '--steps', 'a,', 'Checked.'],
      ['--check', 'fail', '--steps', 'a'],
      ['Checked.', '--steps', 'a'],
      ['--kind', 'done', '--check', 'pass', '--steps', 'a', 'Checked.'],
      ['--check', 'pass', '--steps', 'a', '--kind', 'done', 'Checked.'],
    ])
      expect(planSessionCommand(['send', 'neo:root', ...args], 'worker')).toHaveProperty('reason');
  });
  test('send --breakdown submits a done report with structured steps', () => {
    const steps = [{ title: 'Build', instruction: 'Update the reader', after: [] }];
    const json = JSON.stringify(steps);
    expect(
      planSessionCommand(['send', 'neo:root', '--breakdown', json, 'Drafted.'], 'worker')
    ).toEqual({
      value: {
        name: 'message.send',
        input: { to: 'neo:root', text: 'Drafted.', kind: 'done', steps },
      },
    });
    for (const args of [
      ['--breakdown', 'invalid JSON', 'Drafted.'],
      ['--breakdown', '[]', 'Drafted.'],
      ['--breakdown', json],
      ['--kind', 'done', '--breakdown', json, 'Drafted.'],
    ])
      expect(planSessionCommand(['send', 'neo:root', ...args], 'worker')).toHaveProperty('reason');
  });
  test('send --harder names the todo and requires a reason', () => {
    const args = ['send', 'neo:root', '--harder', 'todo'];
    expect(planSessionCommand([...args, 'New dependency'], 'worker')).toEqual({
      value: {
        name: 'message.send',
        input: { to: 'neo:root', text: 'New dependency', kind: 'done', harder: 'todo' },
      },
    });
    expect(planSessionCommand(args, 'worker')).toHaveProperty('reason');
    expect(planSessionCommand([...args, '--kind', 'done'], 'worker')).toHaveProperty('reason');
  });
  test('send --remaining submits a done report with what is left of the todo', () => {
    const remaining = { todoId: 'todo', items: ['next PR'] };
    const json = JSON.stringify(remaining);
    expect(
      planSessionCommand(['send', 'neo:root', '--remaining', json, 'PR 1 merged.'], 'worker')
    ).toEqual({
      value: {
        name: 'message.send',
        input: { to: 'neo:root', text: 'PR 1 merged.', kind: 'done', remaining },
      },
    });
    for (const bad of ['invalid JSON', '[]', 'null', '"todo"'])
      expect(
        planSessionCommand(['send', 'neo:root', '--remaining', bad, 'Done.'], 'worker')
      ).toEqual({ reason: expect.stringContaining('--remaining requires JSON') });
    for (const args of [
      ['--remaining', json],
      ['--kind', 'done', '--remaining', json, 'Done.'],
      ['--remaining', json, '--kind', 'done', 'Done.'],
      ['Done.', '--remaining', json],
    ])
      expect(planSessionCommand(['send', 'neo:root', ...args], 'worker')).toHaveProperty('reason');
  });
  test('send --question stages a human question with kind question or blocked', () => {
    const question = {
      todoId: 'todo',
      title: 'Pick a region',
      options: ['US', 'EU'],
      language: 'en',
    };
    const json = JSON.stringify(question);
    expect(
      planSessionCommand(['send', 'neo:root', '--question', json, 'Which region?'], 'worker')
    ).toEqual({
      value: {
        name: 'message.send',
        input: { to: 'neo:root', text: 'Which region?', kind: 'question', question },
      },
    });
    expect(
      planSessionCommand(
        ['send', 'neo:root', '--kind', 'blocked', '--question', json, 'Blocked on region'],
        'worker'
      )
    ).toEqual({
      value: {
        name: 'message.send',
        input: { to: 'neo:root', text: 'Blocked on region', kind: 'blocked', question },
      },
    });
    for (const bad of [
      'invalid JSON',
      '[]',
      'null',
      JSON.stringify({ ...question, todoId: '' }),
      JSON.stringify({ ...question, title: 'x'.repeat(81) }),
      JSON.stringify({ ...question, title: 'Pick\none' }),
      JSON.stringify({ ...question, options: ['US'] }),
      JSON.stringify({ ...question, options: ['1', '2', '3', '4', '5', '6', '7'] }),
      JSON.stringify({ ...question, options: ['US', 'x'.repeat(81)] }),
      JSON.stringify({ ...question, language: 'fr' }),
    ])
      expect(planSessionCommand(['send', 'neo:root', '--question', bad, 'Ask.'], 'worker')).toEqual(
        { reason: expect.stringContaining('--question requires JSON') }
      );
    for (const args of [
      ['--question', json],
      ['--kind', 'done', '--question', json, 'Ask.'],
      ['--question', json, '--kind', 'question', 'Ask.'],
      ['Ask.', '--question', json],
    ])
      expect(planSessionCommand(['send', 'neo:root', ...args], 'worker')).toHaveProperty('reason');
  });
  test('a misplaced --from flag fails instead of silently becoming report text', () => {
    for (const args of [
      ['send', 'neo:root', '--kind', 'done', '--from', 'copilot-cli:w1', 'shipped'],
      ['send', 'neo:root', 'shipped', '--from', 'copilot-cli:w1'],
      ['send', '--from', 'copilot-cli:w1', 'neo:root', 'shipped'],
    ])
      expect(planSessionCommand(args, 'worker')).toHaveProperty('reason');
  });
  test('lost-phone reset uses only its explicit local command', () => {
    expect(planSessionCommand(['devices', 'reset-human'], 'cli')).toEqual({
      value: { name: 'device.reset_human', input: {} },
    });
    expect(planSessionCommand(['devices', 'reset-human', 'extra'], 'cli')).toHaveProperty('reason');
  });
  test('the sender is the HyperNeo session first, then the Codex thread, then Claude Code, then Copilot', () => {
    expect(
      resolveSender({
        HYPERNEO_SESSION_ID: 's1',
        CODEX_THREAD_ID: 't1',
        CLAUDE_CODE_SESSION_ID: 'c1',
      })
    ).toBe('s1');
    expect(resolveSender({ CODEX_THREAD_ID: 't1', CLAUDE_CODE_SESSION_ID: 'c1' })).toBe(
      'codex-desktop:t1'
    );
    expect(resolveSender({ CLAUDE_CODE_SESSION_ID: 'c1' })).toBe('claude-code:c1');
    expect(resolveSender({ COPILOT_AGENT_SESSION_ID: 'p1' })).toBe('copilot-cli:p1');
    expect(resolveSender({ CURSOR_CONVERSATION_ID: 'u1' })).toBe('cursor-cli:u1');
  });

  test('send --from names the sender ahead of any session variable', () => {
    expect(
      takeSendFrom(['send', 'neo:root', '--from', 'copilot-cli:w1', '--kind', 'done', 'ok'])
    ).toEqual({ args: ['send', 'neo:root', '--kind', 'done', 'ok'], from: 'copilot-cli:w1' });
    expect(takeSendFrom(['send', 'neo:root', '--from', '--kind', 'done', 'ok']).from).toBeNull();
    expect(
      planSessionCommand(['send', 'neo:root', '--from', '--kind', 'done', 'ok'], 'worker')
    ).not.toHaveProperty('value');
    expect(takeSendFrom(['send', 'neo:root', 'hi', '--from', 'x'])).toEqual({
      args: ['send', 'neo:root', 'hi', '--from', 'x'],
      from: null,
    });
  });

  test('with no sender variable it fails with a clear error and sends nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await runSessionCommand(['send', 'neo-root', 'hi'], { HYPERNEO_SESSION_DOOR: '/nowhere' })
    ).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('hyperneo send: no sender'));
    expect(
      await runSessionCommand(['wake', 'in', '2', 'x'], { HYPERNEO_SESSION_DOOR: '/nowhere' })
    ).toBe(1);
    expect(error).toHaveBeenLastCalledWith(
      expect.stringMatching(/^hyperneo wake: no sender\. Run it inside/)
    );
    error.mockRestore();
  });

  test('build requests only the read-only build operation', () => {
    expect(planSessionCommand(['build'], 'worker-1')).toEqual({
      value: { name: 'system.build', input: {} },
    });
    expect(planSessionCommand(['build', 'extra'], 'worker-1')).toHaveProperty('reason');
  });

  test('reserve-restart requests the local restart reservation without extra arguments', () => {
    expect(planSessionCommand(['reserve-restart'], 'cli')).toEqual({
      value: { name: 'system.restart.reserve', input: {} },
    });
    expect(planSessionCommand(['reserve-restart', 'force'], 'cli')).toHaveProperty('reason');
  });

  test('open accepts only the optional print flag', () => {
    for (const args of [[], ['--print']]) {
      expect(planSessionCommand(['open', ...args], 'cli')).toEqual({
        value: { name: 'device.setup.link', input: {} },
      });
    }
    for (const args of [['--remote'], ['--print', '--print']]) {
      expect(planSessionCommand(['open', ...args], 'cli')).toHaveProperty('reason');
    }
  });
  test('codex-setup uses the local operation and accepts exactly one optional flag', () => {
    for (const [flags, undo, noRemoteControl] of [
      [[], false, false],
      [['--undo'], true, false],
      [['--no-remote-control'], false, true],
    ] as const) {
      expect(planSessionCommand(['codex-setup', ...flags], 'cli')).toEqual({
        value: { name: 'system.codex.setup', input: { undo, noRemoteControl } },
      });
    }
    expect(
      planSessionCommand(['codex-setup', '--undo', '--no-remote-control'], 'cli')
    ).toHaveProperty('reason');
    expect(planSessionCommand(['codex-setup', '--force'], 'cli')).toHaveProperty('reason');
  });

  test('pair makes a code of the named kind, or reopens pairing after a lockout', () => {
    expect(planSessionCommand(['pair'], 'cli')).toEqual({
      value: { name: 'device.pair.create', input: { kind: 'human' } },
    });
    expect(planSessionCommand(['pair', '--kind', 'relay', '--name', 'Push relay'], 'cli')).toEqual({
      value: { name: 'device.pair.create', input: { kind: 'relay', name: 'Push relay' } },
    });
    expect(planSessionCommand(['pair', '--reset-lockout'], 'cli')).toEqual({
      value: { name: 'device.pair.reset_lockout', input: {} },
    });
    expect(planSessionCommand(['pair', '--kind'], 'cli')).toHaveProperty('reason');
    expect(planSessionCommand(['devices'], 'cli')).toEqual({
      value: { name: 'device.list', input: {} },
    });
    expect(planSessionCommand(['devices', 'revoke', 'device-1'], 'cli')).toEqual({
      value: { name: 'device.revoke', input: { deviceId: 'device-1' } },
    });
    expect(planSessionCommand(['devices', 'revoke'], 'cli')).toHaveProperty('reason');
  });

  test('build prints bounded failed health and exits unsuccessfully', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'build-cli-'));
    await writeFile(join(dir, 'local-rpc.credential'), 'a'.repeat(43), { mode: 0o600 });
    const socketPath = join(dir, 'door.sock');
    const value = {
      commit: 'a'.repeat(40),
      version: 'test',
      pid: 1,
      startedAt: 1,
      uptime: 2,
      health: 'fail',
    };
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => response.end(JSON.stringify({ kind: 'completed', value })));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(
        await runSessionCommand(['build'], {
          HYPERNEO_SESSION_ID: 'worker',
          HYPERNEO_SESSION_DOOR: socketPath,
        })
      ).toBe(1);
      expect(output).toHaveBeenCalledWith(JSON.stringify(value, null, 2));
    } finally {
      output.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('send joins the words into one message and question reads by id', () => {
    expect(planSessionCommand(['send', 'neo-root', 'Tests', 'pass.'], 's1')).toEqual({
      value: {
        name: 'message.send',
        input: {
          to: 'neo-root',
          text: 'Tests pass.',
        },
      },
    });
    expect(planSessionCommand(['question', 'q-7'], 's1')).toEqual({
      value: { name: 'neo.question.get', input: { questionId: 'q-7' } },
    });
    expect(planSessionCommand(['send', 'neo-root'], 's1')).toHaveProperty('reason');
  });

  test('pair --qr reports an unreachable daemon instead of crashing', async () => {
    const errors: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((text: string) => errors.push(text));
    try {
      expect(
        await runSessionCommand(['pair', '--qr', '--address', 'https://mac.example.ts.net'], {
          HYPERNEO_SESSION_DOOR: '/nonexistent-hyperneo/session-door.sock',
        })
      ).toBe(1);
    } finally {
      log.mockRestore();
    }
    expect(errors.join('\n')).toContain('not reachable');
  });
});

test('relay is not a session command', () => {
  expect(
    planSessionCommand(
      ['relay', 'q', '--where', 'here', '--when', 'Monday', '--', '  exact words  '],
      's'
    )
  ).toHaveProperty('reason');
  for (const args of [
    ['relay', 'q', '--', 'yes'],
    ['relay', 'q', '--where', 'here', '--when', 'Monday', 'yes'],
    ['relay', 'q', '--where', 'here', '--when', 'Monday', '--'],
  ])
    expect(planSessionCommand(args, 's')).toHaveProperty('reason');
});

describe('hyperneo usage', () => {
  const now = Date.parse('2026-12-02T12:00:00.000Z');
  test('defaults to the last 7 days by day and source', () => {
    expect(planSessionCommand(['usage'], 'cli', now)).toEqual({
      value: {
        name: 'usage.query',
        input: {
          from: '2026-11-25T12:00:00.000Z',
          to: '2026-12-02T12:00:00.000Z',
          bucket: 'day',
          groupBy: 'source',
        },
      },
    });
  });
  test('passes range, bucket and split to usage.query', () => {
    expect(
      planSessionCommand(
        [
          'usage',
          '--from',
          '2026-12-01T00:00:00Z',
          '--to',
          '2026-12-02T00:00:00Z',
          '--bucket',
          'hour',
          '--by',
          'attribution',
        ],
        'cli',
        now
      )
    ).toEqual({
      value: {
        name: 'usage.query',
        input: {
          from: '2026-12-01T00:00:00.000Z',
          to: '2026-12-02T00:00:00.000Z',
          bucket: 'hour',
          groupBy: 'attribution',
        },
      },
    });
    expect(planSessionCommand(['usage', '--days', '1'], 'cli', now)).toMatchObject({
      value: { input: { from: '2026-12-01T12:00:00.000Z' } },
    });
  });
  test('an unknown flag, bucket or date is a usage error', () => {
    expect(planSessionCommand(['usage', '--bucket', 'year'], 'cli', now)).toHaveProperty('reason');
    expect(planSessionCommand(['usage', '--by', 'driver'], 'cli', now)).toHaveProperty('reason');
    expect(planSessionCommand(['usage', '--from', 'soon'], 'cli', now)).toHaveProperty('reason');
    expect(planSessionCommand(['usage', '--days'], 'cli', now)).toHaveProperty('reason');
    for (const days of ['Infinity', '1e9', '0', '-1', 'abc'])
      expect(planSessionCommand(['usage', '--days', days], 'cli', now)).toHaveProperty('reason');
    expect(planSessionCommand(['usage', '--verbose'], 'cli', now)).toHaveProperty('reason');
  });
});

describe('hyperneo wake', () => {
  const now = Date.parse('2026-12-08T12:00:00.000Z');
  const sender = 'codex-desktop:thread-1';
  test('in books a one-time wake and every a repeating one, in minutes', () => {
    expect(planSessionCommand(['wake', 'in', '2', 'Check', 'the', 'PR.'], sender, now)).toEqual({
      value: {
        name: 'schedule.self.create',
        input: { cadence: { kind: 'once', at: now + 120_000 }, note: 'Check the PR.' },
      },
    });
    expect(planSessionCommand(['wake', 'every', '5', 'Check.'], sender, now)).toEqual({
      value: {
        name: 'schedule.self.create',
        input: { cadence: { kind: 'every', everyMs: 300_000 }, note: 'Check.' },
      },
    });
  });
  test('list and delete reach the self-wake operations', () => {
    expect(planSessionCommand(['wake', 'list'], sender, now)).toEqual({
      value: { name: 'schedule.self.list', input: {} },
    });
    expect(planSessionCommand(['wake', 'delete', 's-1'], sender, now)).toEqual({
      value: { name: 'schedule.self.delete', input: { scheduleId: 's-1' } },
    });
  });
  test('zero minutes, a missing note or an unknown mode is refused', () => {
    for (const args of [
      ['wake', 'in', '0', 'x'],
      ['wake', 'in', '2'],
      ['wake', 'in', '1.5', 'x'],
      ['wake', 'at', '2', 'x'],
      ['wake'],
    ])
      expect(planSessionCommand(args, sender, now)).toHaveProperty('reason');
  });
});
