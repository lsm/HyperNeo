import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  type CodexAppServer,
  CodexRequestError,
  connectCodexAppServer,
} from '../../../../src/lib/drivers/codex-app-server';
import { createCodexCutover } from '../../../../src/lib/drivers/codex-cutover';
import {
  admitCodexSteerTurn,
  type CodexDesktopAdapterDeps,
  type CodexThreadDetail,
  codexExchange,
  codexInputEvidence,
  codexRecentInputs,
  codexTurnState,
  createCodexDesktopAdapter,
  queueCodexMessage,
  readCodexTurn,
} from '../../../../src/lib/drivers/codex-desktop-adapter';
import type { CodexThreadFacts } from '../../../../src/lib/drivers/codex-live-requests';
import * as transcriptTail from '../../../../src/lib/drivers/transcript-tail';
import { WorkDetailSchema } from '../../../../src/lib/drivers/types';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations';
import * as sandbox from '../../../../src/lib/drivers/worker-sandbox';
import {
  prepareWorkerSandbox,
  releaseWorkerSandbox,
  workerSandboxPaths,
} from '../../../../src/lib/drivers/worker-sandbox';
import {
  configureLogger,
  getLoggerConfig,
  LogLevel,
  subscribeToStructuredLogs,
} from '../../../../src/lib/logger';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import type { SpawnFn } from '../../../../src/lib/runtime-spawn';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createPushedWorkerRepo } from '../../../helpers/native-worker-worktree';

const NOW = Date.parse('2026-10-04T12:00:00.000Z');

const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, payload });
const heard = (text: string) =>
  line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const said = (text: string) =>
  line('response_item', {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  });

const heardAs = (id: string, text: string, at = '2026-10-04T11:00:00.000Z') =>
  JSON.stringify({
    type: 'response_item',
    timestamp: at,
    payload: { type: 'message', role: 'user', id, content: [{ type: 'input_text', text }] },
  });
const ranAs = (clientId: string, text: string, at = '2026-10-04T11:00:01.000Z') =>
  JSON.stringify({
    type: 'event_msg',
    timestamp: at,
    payload: {
      type: 'item_completed',
      turn_id: 'turn-saved',
      item: {
        type: 'UserMessage',
        id: 'item-saved',
        client_id: clientId,
        content: [{ type: 'text', text, text_elements: [] }],
      },
    },
  });
const saidAt = (text: string, at = '2026-10-04T11:00:05.000Z') =>
  JSON.stringify({
    type: 'response_item',
    timestamp: at,
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
  });

let workerDataDir: string;
beforeEach(() => {
  sandbox.configureWorkerSandbox(() => 'always');
  workerDataDir = mkdtempSync(join(tmpdir(), 'worker-data-'));
  process.env.HYPERNEO_DATA_DIR = workerDataDir;
});
afterEach(() => {
  sandbox.configureWorkerSandbox(() => 'off');
  rmSync(workerDataDir, { recursive: true, force: true });
  delete process.env.HYPERNEO_DATA_DIR;
});

describe('codexInputEvidence', () => {
  const receipt = { executionId: 't1', inputId: 'msg_1' };
  const rollout = [
    heardAs('msg_0', 'earlier ask'),
    saidAt('earlier answer'),
    heardAs('msg_1', 'fix the loader'),
    heard('<environment_context>cwd</environment_context>'),
    saidAt('looking'),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-10-04T11:00:09.000Z',
      payload: { type: 'task_complete', last_agent_message: 'Fixed in #12.' },
    }),
    heardAs('msg_2', 'and the parser?'),
    saidAt('next turn'),
  ];

  test('returns the input and its own turn, stopping at the next human input', () => {
    expect(codexInputEvidence(rollout, receipt, 't1')).toEqual({
      receipt,
      state: 'observed',
      exchange: [
        { at: Date.parse('2026-10-04T11:00:00.000Z'), role: 'user', text: 'fix the loader' },
        { at: Date.parse('2026-10-04T11:00:05.000Z'), role: 'agent', text: 'looking' },
        { at: Date.parse('2026-10-04T11:00:09.000Z'), role: 'agent', text: 'Fixed in #12.' },
      ],
      exchangeCut: false,
    });
  });

  test('keeps the first and the newest replies of a long turn', () => {
    const replies = Array.from({ length: 41 }, (_, index) =>
      saidAt(`step ${index}`, `2026-10-04T11:01:${String(index).padStart(2, '0')}.000Z`)
    );
    expect(codexInputEvidence([heardAs('msg_1', 'fix'), ...replies], receipt, 't1')).toMatchObject({
      state: 'observed',
      exchangeCut: true,
      exchange: [
        { text: 'fix' },
        { text: 'step 0' },
        ...Array.from({ length: 38 }, (_, index) => ({ text: `step ${index + 3}` })),
      ],
    });
  });

  test('is unavailable for another thread, an id outside the tail, or a malformed line', () => {
    expect(codexInputEvidence(rollout, receipt, 't2').state).toBe('unavailable');
    expect(codexInputEvidence(rollout, { ...receipt, inputId: 'msg_9' }, 't1').state).toBe(
      'unavailable'
    );
    expect(codexInputEvidence([heardAs('msg_1', 'fix'), '{"cut'], receipt, 't1').state).toBe(
      'unavailable'
    );
  });
});

test('reads Codex input receipts through tool output and identifies an incomplete line', async () => {
  const path = join(workerDataDir, 'status.jsonl');
  const detail: CodexThreadDetail = {
    thread: {
      id: 't1',
      title: 'Synthetic thread',
      folder: workerDataDir,
      archived: 0,
      updatedAt: NOW,
      rolloutPath: path,
    },
    roots: [],
  };
  const receipt = { executionId: 't1', inputId: 'msg_1' };
  const output = line('response_item', {
    type: 'function_call_output',
    output: 'Synthetic output: "雪"\n'.repeat(1024),
  });
  const input = [
    line('event_msg', { type: 'task_started', turn_id: 'turn-a' }),
    heardAs('msg_1', 'fix'),
  ];
  writeFileSync(path, [...input, output, saidAt('fixed')].join('\n'));
  expect(await readCodexTurn(detail, undefined, receipt)).toMatchObject({
    rollout: { state: 'open', turnId: 'turn-a' },
    reply: 'fixed',
    inputEvidence: {
      state: 'observed',
      exchange: [
        { role: 'user', text: 'fix' },
        { role: 'agent', text: 'fixed' },
      ],
    },
  });

  writeFileSync(
    path,
    [...input, output, '{"type":"response_item","payload":{"type":"function_call_output"'].join(
      '\n'
    )
  );
  expect(await readCodexTurn(detail, undefined, receipt)).toMatchObject({
    rollout: { state: 'open', turnId: 'turn-a' },
    inputEvidence: { state: 'unavailable' },
  });

  writeFileSync(
    path,
    [...input, output.replace('Synthetic output', '\\q'), saidAt('fixed')].join('\n')
  );
  expect(await readCodexTurn(detail, undefined, receipt)).toMatchObject({
    rollout: { state: 'open', turnId: 'turn-a' },
    reply: 'fixed',
    inputEvidence: { state: 'unavailable' },
  });
});

describe('codexTurnState', () => {
  test('reads a finished turn as everything it said, in order, without repeating the final message', () => {
    expect(
      codexTurnState([
        said('an earlier turn'),
        line('event_msg', { type: 'task_complete', last_agent_message: 'an earlier turn' }),
        line('event_msg', { type: 'task_started' }),
        said('Opened https://github.com/o/r/pull/569.'),
        said('Merged #569.'),
        line('event_msg', { type: 'task_complete', last_agent_message: 'Merged #569.' }),
        '',
      ])
    ).toEqual({
      marker: 'task_complete',
      reply: 'Opened https://github.com/o/r/pull/569.\n\nMerged #569.',
    });
  });

  test('keeps the opening and the newest text when a turn says too much', () => {
    const reply =
      codexTurnState([
        line('event_msg', { type: 'task_started' }),
        said('Opened https://github.com/o/r/pull/1.'),
        said('a'.repeat(12_000)),
        said('Done.'),
      ]).reply ?? '';
    expect(reply).toHaveLength(12_000);
    expect(reply.startsWith('Opened https://github.com/o/r/pull/1.\n\n(…)\n\naaa')).toBe(true);
    expect(reply.endsWith('a\n\nDone.')).toBe(true);
  });

  test('reads a running turn with the latest thing it said', () => {
    expect(
      codexTurnState([
        line('event_msg', { type: 'task_complete', last_agent_message: 'old' }),
        line('event_msg', { type: 'task_started' }),
        said('reading the repo'),
        '{"truncated',
      ])
    ).toEqual({ marker: 'task_started', reply: 'reading the repo' });
  });

  test('a finished turn that asked the user and was not answered is waiting on them', () => {
    const ask = line('response_item', {
      type: 'function_call',
      name: 'request_user_input_async',
      call_id: 'c1',
    });
    const done = line('event_msg', { type: 'task_complete', last_agent_message: 'Which one?' });
    const started = line('event_msg', { type: 'task_started' });
    expect(codexTurnState([started, heard('pick one'), ask, done])).toEqual({
      marker: 'task_complete',
      outcome: 'asked',
      reply: 'Which one?',
    });
    expect(codexTurnState([started, ask, heard('the first'), done])).toEqual({
      marker: 'task_complete',
      reply: 'Which one?',
    });
    expect(codexTurnState([ask, done, started, heard('the first'), said('ok')])).toEqual({
      marker: 'task_started',
      reply: 'ok',
    });
  });

  test('a finished turn carries the asked question until its answer arrives', () => {
    const ask = line('response_item', {
      type: 'function_call',
      name: 'request_user_input_async',
      call_id: 'call_1',
      arguments: JSON.stringify({ questions: [{ title: 'Ship it?', options: ['Yes', 'Later'] }] }),
    });
    const accepted = line('response_item', {
      type: 'function_call_output',
      call_id: 'call_1',
      output: '{"accepted":true}',
    });
    const started = line('event_msg', { type: 'task_started' });
    const done = line('event_msg', { type: 'task_complete', last_agent_message: 'Asked.' });
    const answer = heard(
      `<send_user_message_question_reply>\n${JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', 'call_1', 0]), answer: 'Yes' }])}\n</send_user_message_question_reply>`
    );
    expect(codexTurnState([started, heard('go'), ask, accepted, done])).toMatchObject({
      outcome: 'asked',
      question: { id: 'call_1', text: 'Ship it?', actions: ['Yes', 'Later'] },
    });
    expect(codexTurnState([started, heard('go'), ask, accepted, answer, done])).toEqual({
      marker: 'task_complete',
      reply: 'Asked.',
    });
  });

  test('a finished turn that carries an error failed', () => {
    expect(
      codexTurnState([
        line('event_msg', { type: 'task_started' }),
        line('event_msg', { type: 'task_complete', error: 'stream disconnected' }),
      ])
    ).toEqual({ marker: 'task_complete', outcome: 'errored', reply: null });
  });

  test('reports no turn when the tail holds none', () => {
    expect(codexTurnState([said('hello'), 'not json'])).toEqual({ marker: null, reply: 'hello' });
  });
});

describe('codexRecentInputs and reply time', () => {
  test('exposes the native input id used by dispatch receipts', () => {
    expect(codexRecentInputs([heardAs('native-input', 'Direct instruction')])).toEqual([
      {
        at: Date.parse('2026-10-04T11:00:00.000Z'),
        text: 'Direct instruction',
        human: true,
        inputId: 'native-input',
      },
    ]);
  });
  const at = (iso: string, entry: string) =>
    JSON.stringify({ ...JSON.parse(entry), timestamp: iso });

  test('lists what reached the thread, without the context Codex injects', () => {
    expect(
      codexRecentInputs([
        at(
          '2026-10-08T17:46:10.051Z',
          heard('<environment_context>\n  <cwd>/x</cwd>\n</environment_context>')
        ),
        at('2026-10-08T17:46:10.074Z', heard('Continue   the\nwork')),
        at('2026-10-08T17:53:57.904Z', said('Blocked.')),
        heard('no time'),
        '{"truncated',
      ])
    ).toEqual([
      { at: Date.parse('2026-10-08T17:46:10.074Z'), text: 'Continue the work', human: true },
    ]);
  });

  test('keeps agent inputs visible for delivery but never labels them human', () => {
    const entries = codexRecentInputs([
      at('2026-10-08T17:46:10.074Z', heard('Do it\n[HyperNeo agent input]')),
      at('2026-10-08T17:46:11.074Z', heard('Neo routed this to you: do it here.')),
      at('2026-10-08T17:46:12.074Z', heard('Please do it myself.')),
    ]);
    expect(entries.map((entry) => entry.human)).toEqual([false, false, true]);
  });

  test('keeps pre-upgrade Codex worker openings non-human after the driver brief changes', () => {
    const previousOpening = [
      'To trim this thread\'s PR links, call mcp__codex_app__list_artifacts, check each PR\'s GitHub state, then call mcp__codex_app__remove_artifact({artifact_type:"pull_request", url}) for merged/closed PRs; own thread only; never edit ~/.codex state files directly.',
      'Pass yield_time_ms 30000 to exec_command. While a command still runs, wait with one empty write_stdin of yield_time_ms 60000, and give the enclosing exec or wait call the same time; each returns as soon as the command exits, so never poll in short steps.',
      'To wake this thread later, run `hyperneo wake in <minutes> <note>` (or `hyperneo wake every <minutes> <note>`; `hyperneo wake list`, `hyperneo wake delete <id>`), then end your turn; the daemon sends the note here when due.',
    ].join('\n');
    expect(
      codexRecentInputs([
        at('2026-10-08T17:46:13.074Z', heard(`Fix the loader.\n${previousOpening}`)),
      ])
    ).toMatchObject([{ human: false }]);
    const wakeOpening =
      'Pass yield_time_ms 30000 to exec_command; while it runs, wait with one empty write_stdin of yield_time_ms 60000 (give the enclosing wait call the same). It returns as soon as the command exits, so never poll in short steps.\nTo wake this thread later, run `hyperneo wake in|every <minutes> <note>` (`hyperneo wake list`, `hyperneo wake delete <id>`), then end your turn; the daemon sends the note when due.';
    expect(
      codexRecentInputs([at('2026-10-08T17:46:14.074Z', heard(`Fix the loader.\n${wakeOpening}`))])
    ).toMatchObject([{ human: false }]);
  });

  test('times the reply by the line it came from', () => {
    expect(
      codexTurnState([
        at('2026-10-08T17:50:00.000Z', said('working')),
        at(
          '2026-10-08T17:53:57.904Z',
          line('event_msg', { type: 'task_complete', last_agent_message: 'Blocked.' })
        ),
      ])
    ).toEqual({
      marker: 'task_complete',
      reply: 'working\n\nBlocked.',
      replyAt: Date.parse('2026-10-08T17:53:57.904Z'),
    });
    expect(
      codexTurnState([
        line('event_msg', { type: 'task_started' }),
        at('2026-10-08T17:50:00.000Z', said('working')),
      ])
    ).toEqual({
      marker: 'task_started',
      reply: 'working',
      replyAt: Date.parse('2026-10-08T17:50:00.000Z'),
    });
  });
});

describe('codexExchange', () => {
  const at = (iso: string, entry: string) =>
    JSON.stringify({ ...JSON.parse(entry), timestamp: iso });
  const t = (second: number) => `2026-10-08T17:00:${String(second).padStart(2, '0')}.000Z`;

  test('lists the messages after since, without injected context or a repeated final message', () => {
    const lines = [
      at(t(1), heard('Neo asks: continue')),
      at(t(2), heard('<environment_context>\n</environment_context>')),
      at(t(3), said('Checking the tree.')),
      at(t(4), heard('also the footer')),
      at(t(5), said('Blocked: two files missing.')),
      at(
        t(6),
        line('event_msg', {
          type: 'task_complete',
          last_agent_message: 'Blocked: two files missing.',
        })
      ),
    ];
    expect(codexExchange(lines, Date.parse(t(1)), false)).toEqual({
      entries: [
        { at: Date.parse(t(3)), role: 'agent', text: 'Checking the tree.' },
        { at: Date.parse(t(4)), role: 'user', text: 'also the footer' },
        { at: Date.parse(t(5)), role: 'agent', text: 'Blocked: two files missing.' },
      ],
      cut: false,
    });
  });

  test('keeps the latest 40 messages of a long run and marks the earlier ones unread', () => {
    const lines = Array.from({ length: 45 }, (_, index) =>
      at(`2026-10-08T17:01:${String(index).padStart(2, '0')}.000Z`, said(`step ${index}`))
    );
    const { entries, cut } = codexExchange(lines, Date.parse(t(0)), false);
    expect(entries).toHaveLength(40);
    expect(entries[0].text).toBe('step 5');
    expect(entries.at(-1)?.text).toBe('step 44');
    expect(cut).toBe(true);
  });

  test('marks the exchange cut only when the read tail starts after since', () => {
    const lines = [at(t(3), said('late'))];
    expect(codexExchange(lines, Date.parse(t(1)), true).cut).toBe(true);
    expect(codexExchange(lines, Date.parse(t(4)), true).cut).toBe(false);
    expect(codexExchange(lines, Date.parse(t(1)), false).cut).toBe(false);
  });
});

describe('codex-desktop adapter status and send', () => {
  let dir: string;
  let statePath: string;
  let spawned: string[][];

  beforeEach(() => {
    spawned = [];
    dir = mkdtempSync(join(tmpdir(), 'codex-verbs-'));
    statePath = join(dir, 'state_5.sqlite');
    const running = join(dir, 'running.jsonl');
    const finished = join(dir, 'finished.jsonl');
    writeFileSync(
      running,
      [
        line('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
        said('reading the repo'),
      ].join('\n')
    );
    writeFileSync(
      finished,
      [line('event_msg', { type: 'task_complete', last_agent_message: 'Done.' })].join('\n')
    );
    const db = new Database(statePath);
    db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, updated_at_ms INTEGER)`);
    db.exec(`CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT)`);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, git_branch TEXT)`);
    db.exec(`INSERT INTO projects VALUES ('p1', 'dolmen', 1)`);
    db.exec(`INSERT INTO project_roots VALUES ('p1', 0, '/focus/dolmen')`);
    const insert = db.prepare(
      `INSERT INTO threads VALUES (?, ?, '', '', ?, 'vscode', ?, ?, ?, NULL)`
    );
    insert.run('busy', 'loader', '/codex/worktrees/1/dolmen', 0, NOW - 600_000, running);
    insert.run('idle', 'parser', '/focus/dolmen', 0, NOW - 600_000, finished);
    insert.run('old', 'archived one', '/focus/dolmen', 1, NOW - 900_000, finished);
    db.close();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('records the native archive before a failed review lookup', async () => {
    const events: string[] = [];
    const driver = adapter(
      0,
      '',
      async () => ({
        call: async (method) => {
          events.push(method);
          return {};
        },
        close: () => {},
      }),
      undefined,
      '',
      {
        readApprovalReviews: async () => {
          events.push('reviews');
          throw new Error('lookup failed');
        },
      }
    );
    await expect(
      driver.archive!(
        ref('idle'),
        () => null,
        undefined,
        async () => true,
        undefined,
        false,
        undefined,
        async () => {
          events.push('recorded');
        }
      )
    ).rejects.toThrow('lookup failed');
    expect(events).toEqual(['thread/archive', 'recorded', 'reviews']);
  });

  test('archives through its own app-server when the control socket is gone', async () => {
    const calls: string[] = [];
    let closed = false;
    const driver = adapter(
      0,
      '',
      () =>
        Promise.reject(
          new Error(
            'Could not connect to the Codex app-server at /codex/control.sock: it points to /private/tmp/gone, which no longer exists'
          )
        ),
      '/codex/worktrees',
      '',
      {
        bootstrapServer: async () => ({
          call: async (method, params) => {
            calls.push(`${method}:${params.threadId}`);
            return {};
          },
          close: () => {
            closed = true;
          },
        }),
      }
    );
    expect(await driver.archive!({ adapter: driver.id, id: 'idle' }, () => null)).toEqual({
      ok: true,
      value: { archived: true },
    });
    expect(calls).toEqual(['thread/archive:idle']);
    expect(closed).toBe(true);
  });

  test.each(['clean', 'dirty', 'unpushed'])(
    'archive keeps a legacy owned worktree: %s',
    async (state) => {
      const { repo, git } = createPushedWorkerRepo(dir);
      const worktrees = join(dir, 'worktrees'),
        folder = join(worktrees, 'worker');
      git('worktree', 'add', '--detach', folder, 'HEAD');
      if (state === 'dirty') writeFileSync(join(folder, 'keep.txt'), 'uncommitted');
      if (state === 'unpushed')
        expect(
          spawnSync('git', [
            '-C',
            folder,
            '-c',
            'commit.gpgsign=false',
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'user.name=Synthetic',
            '-c',
            'user.email=synthetic@example.invalid',
            'commit',
            '--allow-empty',
            '-m',
            'keep unpushed',
          ]).status
        ).toBe(0);
      const db = new Database(statePath);
      db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(folder, 'idle');
      db.close();
      const driver = adapter(
        0,
        '',
        async () => ({ call: async () => null, close: () => {} }),
        worktrees
      );
      const result = await driver.archive!(ref('idle'), () => null);
      expect(result).toMatchObject({
        ok: true,
        value: { archived: true, worktree: { directory: folder, removed: false } },
      });
      if (state !== 'clean')
        expect(JSON.stringify(result)).toMatch(state === 'dirty' ? /changes/ : /unpushed/);
      const cleanup = spawnSync('git', ['worktree', 'remove', '--force', '--', folder], {
        cwd: repo,
        encoding: 'utf8',
      });
      expect(cleanup.stderr).toMatch(/locked work(?:ing )?tree/);
      expect(cleanup.status).toBe(128);
      expect(existsSync(folder)).toBe(true);
    }
  );

  test.each(['present', 'missing', 'unreadable'])(
    'archives a Codex thread whose rollout shows no live turn (%s rollout)',
    async (rollout) => {
      if (rollout !== 'present') rmSync(join(dir, 'finished.jsonl'));
      if (rollout === 'unreadable') mkdirSync(join(dir, 'finished.jsonl'));
      const root = join(dir, 'prepared');
      mkdirSync(join(root, '.git'), { recursive: true });
      const env = await prepareWorkerSandbox(root);
      const db = new Database(statePath);
      db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(root, 'idle');
      db.close();
      const calls: string[] = [];
      let closed = false;
      const driver = adapter(0, '', async () => ({
        call: async (method, params) => {
          calls.push(method);
          expect(params.threadId).toBe('idle');
          return {};
        },
        close: () => {
          closed = true;
        },
      }));
      const result = await driver.archive!({ adapter: driver.id, id: 'idle' }, () => null);
      expect(result.ok).toBe(true);
      expect(existsSync(env.TMPDIR)).toBe(true);
      expect(existsSync(env.XDG_CACHE_HOME)).toBe(true);
      expect(existsSync(root)).toBe(true);
      await releaseWorkerSandbox(root);
      expect(calls).toEqual(['thread/archive']);
      expect(closed).toBe(true);
    }
  );

  test('unarchives an archived Codex thread and leaves an open one alone', async () => {
    const calls: string[] = [];
    const driver = adapter(0, '', async () => ({
      call: async (method, params) => {
        calls.push(`${method}:${params.threadId}`);
        return {};
      },
      close: () => {},
    }));
    expect(driver.capabilities).toContain('unarchive');
    expect(await driver.unarchive!({ adapter: driver.id, id: 'old' })).toEqual({
      ok: true,
      value: { unarchived: true },
    });
    expect(await driver.unarchive!({ adapter: driver.id, id: 'idle' })).toEqual({
      ok: true,
      value: { unarchived: false },
    });
    expect(calls).toEqual(['thread/unarchive:old']);
  });

  test('keeps runtime files for an already archived Codex thread', async () => {
    const root = join(dir, 'prepared');
    mkdirSync(join(root, '.git'), { recursive: true });
    const env = await prepareWorkerSandbox(root);
    const db = new Database(statePath);
    db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(root, 'old');
    db.close();
    try {
      const driver = adapter();
      expect(await driver.archive!({ adapter: driver.id, id: 'old' }, () => null)).toEqual({
        ok: true,
        value: { archived: false },
      });
      expect(existsSync(env.TMPDIR)).toBe(true);
      expect(existsSync(env.XDG_CACHE_HOME)).toBe(true);
    } finally {
      await releaseWorkerSandbox(root);
    }
  });

  test('a running rollout, late refusal and an already archived thread never call thread/archive', async () => {
    appendFileSync(join(dir, 'running.jsonl'), `\n${said('x'.repeat(5 * 1024 * 1024))}`);
    const calls: string[] = [];
    const recording = async (): Promise<CodexAppServer> => ({
      call: async (method) => {
        calls.push(method);
        return {};
      },
      close: () => {},
    });
    const driver = adapter(0, '', recording, '/codex/worktrees', '', {
      bootstrapServer: recording,
    });
    expect(await driver.archive!({ adapter: driver.id, id: 'busy' }, () => null)).toMatchObject({
      ok: false,
      reason: 'busy',
    });
    expect(
      await driver.archive!({ adapter: driver.id, id: 'idle' }, () => ({
        ok: false,
        reason: 'busy',
        detail: 'new',
      }))
    ).toMatchObject({ ok: false, reason: 'busy' });
    expect(await driver.archive!({ adapter: driver.id, id: 'old' }, () => null)).toEqual({
      ok: true,
      value: { archived: false },
    });
    expect(calls).toEqual([]);
  });

  function adapter(
    exitCode = 0,
    stderr = '',
    appServer: () => Promise<CodexAppServer> = async () => ({
      call: async () => {
        throw new Error('thread/queue/add: method not found (-32601)');
      },
      close: () => {},
    }),
    worktreesDir = '/codex/worktrees',
    stdout = '',
    overrides: {
      readApprovalReviews?: CodexDesktopAdapterDeps['readApprovalReviews'];
      bootstrapServer?: () => Promise<CodexAppServer>;
      newId?: () => string;
      onSpawn?: () => void;
      realServer?: boolean;
      desktopRunning?: () => Promise<boolean>;
      desktopSocketPath?: string;
      admitWork?: ReturnType<typeof createCodexCutover>['admit'];
      liveRequests?: CodexDesktopAdapterDeps['liveRequests'];
    } = {}
  ) {
    const spawn: SpawnFn = (args) => {
      spawned.push(args);
      overrides.onSpawn?.();
      return {
        stdout: new Response(stdout).body,
        stderr: new Response(stderr).body,
        exited: Promise.resolve(exitCode),
        exitCode,
        kill: () => {},
      };
    };
    return createCodexDesktopAdapter({
      readApprovalReviews: overrides.readApprovalReviews,
      bootstrapServer: overrides.bootstrapServer ?? (() => Promise.reject(new Error('not used'))),
      prepareDesktopProject: async () => 'project-1',
      startDesktopTurn: async () => {
        throw new Error('not used');
      },
      statePath,
      admitWork: overrides.admitWork,
      ...(overrides.desktopSocketPath ? { desktopSocketPath: overrides.desktopSocketPath } : {}),
      desktopRunning: overrides.desktopRunning ?? (async () => false),
      worktreesDir,
      machine: 'laptop',
      now: () => NOW,
      spawn,
      appServer: async () => {
        const server = await appServer();
        if (overrides.realServer) return server;
        let queueing = false;
        return {
          ...server,
          call: async (method, params) => {
            if (method === 'thread/loaded/list') {
              queueing = true;
              return { data: ['idle', 'busy'], nextCursor: null };
            }
            if (queueing && method === 'thread/turns/list')
              return { data: [{ id: 'turn-1', status: 'inProgress' }] };
            return server.call(method, params);
          },
        };
      },
      folderExists: () => true,
      makeFolder: () => {},
      homeDir: '/Users/test',
      gitCheckout: async () => null,
      newId: overrides.newId ?? (() => 'abcd1234-0000'),
      liveRequests: overrides.liveRequests ?? live({ busy: settledRun }).requests,
    });
  }

  const ref = (id: string) => ({ adapter: 'codex-desktop', id });
  const settledRun = { live: { active: true, waiting: false, turnId: 'turn-1', settled: true } };
  const settledWait = { live: { active: true, waiting: true, turnId: 'turn-1', settled: true } };
  function live(facts: Record<string, Partial<CodexThreadFacts>>) {
    const reconciled: [string, string | undefined][] = [];
    return {
      reconciled,
      facts,
      requests: {
        facts: (threadId: string): CodexThreadFacts => ({
          terminal: new Set(),
          prompts: [],
          reconciling: false,
          ...facts[threadId],
        }),
        reconcile: (threadId: string, rolloutTurn?: string) => {
          reconciled.push([threadId, rolloutTurn]);
        },
      },
    };
  }

  test('status refuses busy and asks to reconcile an open turn with no live fact', async () => {
    const observer = live({});
    const driver = adapter(0, '', undefined, '/codex/worktrees', '', {
      liveRequests: observer.requests,
    });
    expect(await driver.status!(ref('busy'))).toMatchObject({ ok: false, reason: 'busy' });
    expect(observer.reconciled).toEqual([['busy', 'turn-1']]);
    observer.facts.busy = {
      ...settledWait,
      prompts: [{ turnId: 'turn-1', text: 'Approve command: bun test' }],
    };
    expect(await driver.status!(ref('busy'))).toMatchObject({
      ok: true,
      value: { status: 'needs_you', waitingFor: 'Approve command: bun test' },
    });
    observer.facts.busy = { terminal: new Set(['turn-1']) };
    expect(await driver.status!(ref('busy'))).toMatchObject({
      ok: true,
      value: { status: 'done' },
    });
    expect(observer.reconciled).toHaveLength(1);
  });

  test('a missing rollout reads busy until the observer settles the thread', async () => {
    rmSync(join(dir, 'running.jsonl'));
    const observer = live({});
    const driver = adapter(0, '', undefined, '/codex/worktrees', '', {
      liveRequests: observer.requests,
    });
    expect(await driver.status!(ref('busy'))).toMatchObject({ ok: false, reason: 'busy' });
    expect(observer.reconciled).toEqual([['busy', undefined]]);
    observer.facts.busy = settledWait;
    expect(await driver.status!(ref('busy'))).toMatchObject({
      ok: true,
      value: { status: 'needs_you' },
    });
  });

  test.each([false, true])(
    'bounds concurrent transcript reads and returns queued statuses after a failure (receipt: %s)',
    async (withReceipt) => {
      const driver = adapter();
      const receipt = withReceipt ? { executionId: 'idle', inputId: 'msg_1' } : undefined;
      const finish = Promise.withResolvers<void>();
      let started = 0;
      const read = vi.spyOn(transcriptTail, 'readTailLines').mockImplementation(async () => {
        const index = started++;
        await finish.promise;
        if (index === 0) throw new Error('transcript unavailable');
        return { lines: [heardAs('msg_1', 'go'), saidAt('Done.')], truncated: false };
      });
      const requests = Array.from({ length: 6 }, () =>
        driver.status!(ref('idle'), undefined, receipt)
      );
      try {
        await vi.waitFor(() => expect(started).toBeGreaterThanOrEqual(2));
        await setImmediate();
        expect(started).toBe(2);
      } finally {
        finish.resolve();
        await Promise.allSettled(requests);
        read.mockRestore();
      }
      expect(started).toBe(6);
      const results = await Promise.all(requests);
      const replies = results.flatMap((result) =>
        result.ok && result.value.lastReply === 'Done.' ? [result.value] : []
      );
      expect(replies).toHaveLength(5);
      if (receipt) {
        for (const reply of replies) {
          expect(reply.inputEvidence).toMatchObject({ receipt, state: 'observed' });
        }
      }
    }
  );

  test('sessions and find report reconciliation and settled waits with a newer activity time', async () => {
    const observer = live({});
    const driver = adapter(0, '', undefined, '/codex/worktrees', '', {
      liveRequests: observer.requests,
    });
    const listed = async () => {
      const rows = await driver.sessions!();
      const groups = await driver.find({ includeClosed: true, limit: 0 });
      const found = groups.flatMap((group) => group.work).find((work) => work.ref.id === 'idle');
      const row = rows.find((session) => session.id === 'idle');
      return [row?.status, row?.lastActivityAt, found?.status, found?.lastActivityAt];
    };
    expect(await listed()).toEqual(['done', NOW - 600_000, 'done', NOW - 600_000]);
    observer.facts.idle = { ...settledWait, reconciling: true };
    expect(await listed()).toEqual(['running', NOW - 599_999, 'running', NOW - 599_999]);
    observer.facts.idle = settledWait;
    expect(await listed()).toEqual(['needs_you', NOW - 599_998, 'needs_you', NOW - 599_998]);
  });

  test('holds a desktop send until an idle cutover completes', async () => {
    const gate = createCodexCutover(async () => true);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const cutover = gate.atIdle(async () => {
      started.resolve();
      await finish.promise;
    });
    const calls: string[] = [];
    const driver = adapter(
      0,
      '',
      async () => ({
        call: async (method) => {
          calls.push(method);
          return { queuedSubmission: { id: 'queue-after-cutover' } };
        },
        close: () => {},
      }),
      undefined,
      '',
      { admitWork: gate.admit }
    );
    await started.promise;
    const result = driver.send!(ref('idle'), 'next task', user);
    try {
      await setImmediate();
      expect(calls).toEqual([]);
    } finally {
      finish.resolve();
      await cutover;
      await expect(result).resolves.toMatchObject({
        ok: true,
        value: { queuedSubmissionId: 'queue-after-cutover' },
      });
    }
    expect(calls).toEqual(['thread/queue/add']);
  });

  test('work.start reuses an idle Codex worker using its real recorded status identity', async () => {
    writeFileSync(
      join(dir, 'finished.jsonl'),
      [
        line('turn_context', { model: 'gpt-6.1-sol', effort: 'high' }),
        line('event_msg', { type: 'task_complete' }),
      ].join('\n')
    );
    const driver = adapter(0, '', undefined, '/codex/worktrees', '', {
      bootstrapServer: async () => ({
        call: async () => ({
          data: [
            {
              id: 'sol',
              model: 'gpt-6.1-sol',
              displayName: 'Sol 6.1',
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
            },
          ],
          nextCursor: null,
        }),
        close: () => {},
      }),
    });
    const sent: string[] = [];
    const registry = createOperationRegistry(
      createWorkVerbOperations({
        adapters: () => [
          {
            ...driver,
            send: async (ref) => {
              sent.push(ref.id);
              return { ok: true, value: { delivered: true } };
            },
            start: async () => {
              throw new Error('must reuse the real Codex worker');
            },
          },
        ],
        remote: { list: () => [], invoke: async () => ({}) },
        daemonName: 'laptop',
        freeWorkers: () => new Set(['idle']),
      })
    );
    const outcome = await invokeOperation(
      registry,
      'work.start',
      {
        adapter: 'codex-desktop',
        place: { machine: 'laptop', folder: '/focus/dolmen', name: 'dolmen' },
        title: 'next',
        message: 'next task',
        model: 'Sol 6.1',
        effort: 'HIGH',
      },
      { source: 'internal', role: 'neo', sessionId: 'neo' }
    );
    expect(outcome).toMatchObject({
      kind: 'completed',
      value: {
        ok: true,
        value: { ref: { id: 'idle' }, model: 'gpt-6.1-sol', effort: 'high', reused: true },
      },
    });
    expect(sent).toEqual(['idle']);
    expect(spawned).toEqual([]);
  });

  test('status reports only the latest recorded Codex turn configuration', async () => {
    const rollout = join(dir, 'finished.jsonl');
    writeFileSync(
      rollout,
      [
        line('turn_context', { model: 'gpt-6-luna', effort: 'low' }),
        line('turn_context', { model: 'gpt-6.1-sol', effort: ' HIGH ' }),
        line('event_msg', { type: 'task_complete' }),
      ].join('\n')
    );
    const driver = adapter();
    expect(await driver.status!(ref('idle'))).toMatchObject({
      ok: true,
      value: { model: 'gpt-6.1-sol', effort: 'high' },
    });
    appendFileSync(rollout, '\n' + line('turn_context', { model: 'gpt-6.1-sol' }));
    const latest = await driver.status!(ref('idle'));
    expect(latest.ok && latest.value.model).toBe('gpt-6.1-sol');
    expect(latest.ok && latest.value.effort).toBeUndefined();
    appendFileSync(rollout, '\n' + line('turn_context', { model: null, effort: null }));
    const unknown = await driver.status!(ref('idle'));
    expect(unknown.ok && unknown.value.model).toBeUndefined();
    expect(unknown.ok && unknown.value.effort).toBeUndefined();
  });

  test.each([
    '',
    'permissionProfile/list',
    'thread/loaded/list',
    'thread/resume',
    'thread/settings/update',
  ])('saved unloaded input reaches its reply or names the failed step: %s', async (failedStep) => {
    const server = createServer();
    const sockets = new WebSocketServer({ server });
    const path = join(dir, 'unloaded.sock');
    let loaded = false;
    let consumed = 0;
    let clientId = '';
    const calls: string[] = [];
    const policy = vi
      .spyOn(sandbox, 'resumeWorkerSandbox')
      .mockResolvedValue(sandbox.codexWorkerSandbox(dir));
    sockets.on('connection', (socket) =>
      socket.on('message', (bytes) => {
        const request = JSON.parse(String(bytes));
        if (request.id === undefined) return;
        calls.push(request.method);
        const reply = (result: unknown) => socket.send(JSON.stringify({ id: request.id, result }));
        if (request.method === failedStep) {
          socket.close();
          return;
        }
        if (request.method === 'thread/loaded/list') {
          reply({ data: loaded ? ['idle'] : [], nextCursor: null });
          return;
        }
        if (request.method === 'permissionProfile/list') {
          reply({ data: [{ id: 'hyperneo-worker', allowed: true }] });
          return;
        }
        if (request.method === 'thread/resume') {
          expect(request.params.permissions).toBe('hyperneo-worker');
          expect(request.params.sandboxPolicy).toBeUndefined();
          loaded = true;
          reply({});
          return;
        }
        if (!loaded && ['thread/settings/update', 'thread/queue/add'].includes(request.method)) {
          socket.send(
            JSON.stringify({
              id: request.id,
              error: { code: -32600, message: 'thread not found: idle' },
            })
          );
          return;
        }
        if (request.method === 'thread/turns/list') {
          reply({ data: [{ id: 'turn-1', status: 'inProgress' }] });
          return;
        }
        if (request.method === 'thread/queue/add') {
          consumed++;
          clientId = request.params.clientUserMessageId;
          appendFileSync(
            join(dir, 'finished.jsonl'),
            `\n${heardAs('msg_saved', request.params.input[0].text)}\n${ranAs(clientId, request.params.input[0].text)}\n${saidAt('Received saved work.')}`
          );
          reply({ queuedSubmission: { id: 'saved-queue' } });
          return;
        }
        reply({});
      })
    );
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      const driver = adapter(0, '', () => connectCodexAppServer(path), undefined, '', {
        realServer: true,
      });
      const result = await driver.send!(ref('idle'), 'continue saved work', user);
      if (failedStep) {
        expect(result).toMatchObject({
          ok: false,
          reason: 'not_delivered',
          notSent: true,
          detail: expect.stringContaining(failedStep),
        });
        expect(consumed).toBe(0);
      } else {
        expect(result).toEqual({
          ok: true,
          value: { delivered: false, queuedSubmissionId: 'saved-queue', clientMessageId: clientId },
        });
        expect(consumed).toBe(1);
        const status = await driver.status!(ref('idle'));
        expect(JSON.stringify(status)).toContain('Received saved work.');
        expect(calls.filter((method) => method !== 'initialize')).toEqual([
          'permissionProfile/list',
          'thread/loaded/list',
          'thread/resume',
          'thread/settings/update',
          'thread/turns/list',
          'thread/queue/add',
        ]);
      }
    } finally {
      policy.mockRestore();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test.each([true, false])(
    'existing-thread sends route by Desktop ownership (Desktop running: %s)',
    async (desktopRunning) => {
      const calls: string[] = [];
      const driver = adapter(
        0,
        '',
        async () => ({
          call: async (method) => {
            calls.push(method);
            if (method === 'thread/queue/add') return { queuedSubmission: { id: 'queue-1' } };
            if (method === 'thread/resume') return {};
            throw new Error(`Unexpected app-server call ${method}`);
          },
          close: () => {},
        }),
        undefined,
        '',
        { desktopRunning: async () => desktopRunning }
      );
      const result = await driver.send!(ref('idle'), 'continue held work', user);
      const queued = await driver.queue!(ref('idle'), 'next task after this turn', user);
      if (desktopRunning) {
        expect(result).toMatchObject({
          ok: false,
          reason: 'not_delivered',
          notSent: true,
          detail: expect.stringContaining('ownership endpoint is unavailable'),
        });
        expect(queued).toEqual({
          ok: true,
          value: {
            delivered: false,
            queuedSubmissionId: 'queue-1',
            clientMessageId: 'abcd1234-0000',
          },
        });
        expect(calls).toEqual(['thread/queue/add']);
      } else {
        expect(result).toEqual({
          ok: true,
          value: {
            delivered: false,
            queuedSubmissionId: 'queue-1',
            clientMessageId: 'abcd1234-0000',
          },
        });
        expect(queued).toEqual({
          ok: true,
          value: {
            delivered: false,
            queuedSubmissionId: 'queue-1',
            clientMessageId: 'abcd1234-0000',
          },
        });
        expect(calls).toEqual(['thread/queue/add', 'thread/queue/add']);
      }
    }
  );

  test.each([
    ['a transport error', () => Promise.reject(new Error('socket hang up'))],
    ['an unusable acknowledgement', () => Promise.resolve({})],
  ])(
    'an uncertain queue add after %s still reports failure and keeps its client id',
    async (_, answer) => {
      const driver = adapter(0, '', async () => ({
        call: async (method) => {
          if (method === 'thread/queue/add') return answer();
          if (method === 'thread/resume') return {};
          throw new Error(`Unexpected app-server call ${method}`);
        },
        close: () => {},
      }));
      const result = await driver.send!(ref('idle'), 'continue held work', user);
      expect(result).toMatchObject({
        ok: false,
        reason: 'not_delivered',
        clientMessageId: 'abcd1234-0000',
      });
      expect(result.ok || result.notSent).toBeFalsy();
    }
  );

  test('a queue send falls back to the app-server when Desktop ownership cannot be reached', async () => {
    const calls: string[] = [];
    const driver = adapter(
      0,
      '',
      async () => ({
        call: async (method) => {
          calls.push(method);
          if (method === 'thread/queue/add') return { queuedSubmission: { id: 'queue-1' } };
          throw new Error(`Unexpected app-server call ${method}`);
        },
        close: () => {},
      }),
      undefined,
      '',
      { desktopRunning: async () => true, desktopSocketPath: join(dir, 'missing-ipc.sock') }
    );
    await expect(driver.queue!(ref('idle'), 'next task after this turn', user)).resolves.toEqual({
      ok: true,
      value: { delivered: false, queuedSubmissionId: 'queue-1', clientMessageId: 'abcd1234-0000' },
    });
    expect(calls).toEqual(['thread/queue/add']);
  });

  test.each(['', '  Final Codex message 🔬\n'.repeat(400)])(
    'exposes explicit turn-end payloads without borrowing earlier prose: %s',
    async (message) => {
      const stamp = new Date(NOW).toISOString();
      writeFileSync(
        join(dir, 'finished.jsonl'),
        [
          saidAt('Earlier commentary'),
          JSON.stringify({
            type: 'event_msg',
            timestamp: stamp,
            payload: { type: 'task_complete', turn_id: 'ended-turn', last_agent_message: message },
          }),
        ].join('\n')
      );
      const detail = await adapter().status!(ref('idle'), NOW - 1);
      expect(WorkDetailSchema.parse(detail.ok ? detail.value : null)).toMatchObject({
        turnEnds: [{ id: 'ended-turn', at: NOW, message }],
      });
    }
  );

  test.each([
    [
      '<heartbeat><automation_id>reviewbot-test</automation_id><decision>DONT_NOTIFY</decision><message>Healthy</message></heartbeat>',
      false,
    ],
    [
      '<heartbeat>\n <automation_id>reviewbot-test</automation_id>\n <decision>NOTIFY</decision>\n <message>Failed</message>\n</heartbeat>',
      true,
    ],
    [
      'Example: <heartbeat><automation_id>test</automation_id><decision>DONT_NOTIFY</decision><message>Healthy</message></heartbeat>',
      true,
    ],
    [
      '<heartbeat><automation_id>test</automation_id><decision>DONT_NOTIFY</decision><message>Healthy</message></heartbeat> extra',
      true,
    ],
    [
      '<heartbeat><automation_id>test</automation_id><decision>DONT_NOTIFY</decision><decision>NOTIFY</decision><message>Healthy</message></heartbeat>',
      true,
    ],
    ['<heartbeat><decision>DONT_NOTIFY</decision><message>Healthy</message></heartbeat>', true],
    ['Worker blocked; <decision>DONT_NOTIFY</decision>', true],
  ])(
    'preserves final messages while exposing heartbeat wake admission: %s',
    async (message, notify) => {
      writeFileSync(
        join(dir, 'finished.jsonl'),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(NOW).toISOString(),
          payload: {
            type: 'task_complete',
            turn_id: 'heartbeat-turn',
            last_agent_message: message,
          },
        })
      );
      const detail = await adapter().status!(ref('idle'), NOW - 1);
      const parsed = WorkDetailSchema.parse(detail.ok ? detail.value : null);
      expect(parsed.turnEnds?.[0].message).toBe(message);
      expect((parsed.turnEnds?.[0] as { notify?: boolean }).notify !== false).toBe(notify);
    }
  );

  test.each(['busy', 'idle'])(
    'automatic input waits in the native queue for %s without starting another writer',
    async (id) => {
      const calls: string[] = [];
      const driver = adapter(0, '', async () => ({
        call: async (method) => {
          calls.push(method);
          if (method !== 'thread/queue/add') throw new Error('Must only enqueue');
          return { queuedSubmission: { id: 'pending-input' } };
        },
        close: () => {},
      }));
      expect(await driver.send!(ref(id), 'next task', user)).toEqual({
        ok: true,
        value: {
          delivered: false,
          queuedSubmissionId: 'pending-input',
          clientMessageId: 'abcd1234-0000',
        },
      });
      expect(calls).toEqual(['thread/queue/add']);
      expect(spawned).toEqual([]);
    }
  );

  test('work.send queues automatic input behind the running turn', async () => {
    const calls: string[] = [];
    const driver = adapter(0, '', async () => ({
      call: async (method) => {
        calls.push(method);
        if (method === 'thread/turns/list')
          return { data: [{ id: 'live-turn', status: 'inProgress' }] };
        if (method === 'turn/steer') return { turnId: 'live-turn' };
        return { queuedSubmission: { id: 'queued' } };
      },
      close: () => {},
    }));
    const registry = createOperationRegistry(
      createWorkVerbOperations({
        adapters: () => [driver],
        daemonName: 'test',
        isOpenTodo: (todoId) => todoId === 'open-todo',
        acceptedTodo: () => true,
        noticeReply: () => true,
        todoWorker: { on: () => true, runs: () => true, wait: async () => 'none' },
        remote: { list: () => [], invoke: async () => ({}) },
      })
    );
    expect(
      await invokeOperation(
        registry,
        'work.send',
        { ref: ref('busy'), message: 'use the parser', todoId: 'open-todo' },
        { source: 'mcp', role: 'neo', sessionId: 'neo' }
      )
    ).toEqual({
      kind: 'completed',
      value: {
        ok: true,
        value: { delivered: false, queuedSubmissionId: 'queued', clientMessageId: 'abcd1234-0000' },
      },
    });
    expect(calls).toEqual(['thread/queue/add']);
  });

  test('stop interrupts the running turn through the shared app-server', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    let closed = false;
    const server = async (): Promise<CodexAppServer> => ({
      call: async (method, params) => {
        calls.push([method, params]);
        return {};
      },
      close: () => {
        closed = true;
      },
    });
    expect(await adapter(0, '', server).stop?.(ref('busy'), user)).toEqual({
      ok: true,
      value: { stopped: true },
    });
    expect(calls).toEqual([['turn/interrupt', { threadId: 'busy', turnId: 'turn-1' }]]);
    expect(closed).toBe(true);
    expect(await adapter(0, '', server).stop?.(ref('idle'), user)).toEqual({
      ok: true,
      value: { stopped: false },
    });
    expect(calls).toHaveLength(1);
  });

  test('stop finds a turn that began before the recent rollout and reports one that just ended', async () => {
    const calls: string[] = [];
    const chatty = join(dir, 'running.jsonl');
    appendFileSync(chatty, `\n${said('x'.repeat(5 * 1024 * 1024))}`);
    const finishing = async (): Promise<CodexAppServer> => ({
      call: async (_method, params) => {
        calls.push(String(params.turnId));
        if (calls.length === 1) return {};
        appendFileSync(chatty, `\n${line('event_msg', { type: 'task_complete' })}`);
        throw new Error('turn/interrupt got no answer from the Codex app-server.');
      },
      close: () => {},
    });
    expect(await adapter(0, '', finishing).stop?.(ref('busy'), user)).toEqual({
      ok: true,
      value: { stopped: true },
    });
    expect(await adapter(0, '', finishing).stop?.(ref('busy'), user)).toEqual({
      ok: true,
      value: { stopped: false },
    });
    expect(calls).toEqual(['turn-1', 'turn-1']);
  });

  test('stop leaves threads Codex Desktop runs itself to the app', async () => {
    const server = async (): Promise<CodexAppServer> => ({
      call: async () => {
        throw new Error('turn/interrupt: {"code":-32600,"message":"thread not found: busy"}');
      },
      close: () => {},
    });
    expect(await adapter(0, '', server).stop?.(ref('busy'), user)).toEqual({
      ok: false,
      reason: 'unsupported',
      detail: 'Codex Desktop runs thread busy itself; stop it in the app.',
    });
    expect(
      await adapter(0, '', () => Promise.reject(new Error('offline'))).stop?.(ref('busy'), user)
    ).toMatchObject({
      ok: false,
      reason: 'unreachable',
    });
    expect(await adapter().stop?.(ref('nope'), user)).toMatchObject({ reason: 'not_found' });
  });

  test('status preserves a worktree whose project has no git link', async () => {
    expect(await adapter().status?.(ref('busy'))).toEqual({
      ok: true,
      value: {
        ref: ref('busy'),
        title: 'loader',
        place: { machine: 'laptop', folder: '/codex/worktrees/1/dolmen', name: 'dolmen' },
        execution: { directory: '/codex/worktrees/1/dolmen', machine: 'laptop' },
        status: 'running',
        lastActivityAt: NOW - 600_000,
        link: 'codex://threads/busy',
        lastReply: 'reading the repo',
        recentInputs: [],
      },
    });
    expect(await adapter().status?.(ref('idle'))).toMatchObject({
      ok: true,
      value: { status: 'done', lastReply: 'Done.' },
    });
    expect(await adapter().status?.(ref('nope'))).toMatchObject({ ok: false, reason: 'not_found' });
    appendFileSync(
      join(dir, 'finished.jsonl'),
      `\n${heardAs('msg_9', 'ship it')}\n${saidAt('shipped')}`
    );
    const receipt = { executionId: 'idle', inputId: 'msg_9' };
    expect(await adapter().status?.(ref('idle'), undefined, receipt)).toMatchObject({
      ok: true,
      value: { inputEvidence: { receipt, state: 'observed', exchangeCut: false } },
    });
    expect(await adapter().status?.(ref('busy'), undefined, receipt)).toMatchObject({
      ok: true,
      value: { inputEvidence: { receipt, state: 'unavailable' } },
    });
  });

  test('status preserves execution cwd separately from the folded project location', async () => {
    const directory = join(dir, 'worktree');
    mkdirSync(directory);
    writeFileSync(join(directory, '.git'), 'gitdir: /focus/dolmen/.git/worktrees/test\n');
    const db = new Database(statePath);
    db.prepare('UPDATE threads SET cwd = ? WHERE id = ?').run(directory, 'busy');
    db.close();
    const result = await adapter(0, '', undefined, dir).status!(ref('busy'));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(WorkDetailSchema.parse(result.value)).toMatchObject({
      place: { folder: '/focus/dolmen' },
      execution: { directory, machine: 'laptop' },
    });
  });

  test.each(['', 'relative/worktree'])('status omits unusable execution cwd %s', async (cwd) => {
    const db = new Database(statePath);
    db.prepare('UPDATE threads SET cwd = ? WHERE id = ?').run(cwd, 'idle');
    db.close();
    const result = await adapter().status!(ref('idle'));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.value.execution).toBeUndefined();
    expect(result.value.lastReply).toBe('Done.');
  });

  test('status reports a question waiting on the user and a turn that errored', async () => {
    const rollout = join(dir, 'finished.jsonl');
    appendFileSync(
      rollout,
      `\n${line('event_msg', { type: 'task_started' })}\n${line('response_item', { type: 'function_call', name: 'request_user_input_async', call_id: 'call_2', arguments: JSON.stringify({ questions: [{ title: 'Which one?', options: ['A', 'B'] }] }) })}\n${line('event_msg', { type: 'task_complete', last_agent_message: 'Which one?' })}`
    );
    expect(await adapter().status?.(ref('idle'))).toMatchObject({
      ok: true,
      value: {
        status: 'needs_you',
        waitingFor: 'Which one?',
        turnQuestion: { id: 'call_2', text: 'Which one?', actions: ['A', 'B'] },
      },
    });
    appendFileSync(
      rollout,
      `\n${line('event_msg', { type: 'task_started' })}\n${line('event_msg', { type: 'task_complete', error: 'boom' })}`
    );
    expect(await adapter().status?.(ref('idle'))).toMatchObject({
      ok: true,
      value: { status: 'failed' },
    });
  });

  const user = { from: 'chat', caller: { source: 'rpc' as const, principal: 'local' } };

  test('renames with Desktop closed through the owned server and closes it', async () => {
    const call = vi.fn(async () => ({}));
    const close = vi.fn();
    const desktop = vi.fn(async () => {
      throw new Error('Desktop is closed');
    });
    const driver = adapter(0, '', desktop, undefined, '', {
      bootstrapServer: async () => ({ call, close }),
      desktopRunning: async () => false,
    });
    expect(await driver.rename!(ref('busy'), 'Codex hyperneo 2', user)).toEqual({
      ok: true,
      value: { renamed: true, title: 'Codex hyperneo 2' },
    });
    expect(call).toHaveBeenCalledWith('thread/name/set', {
      threadId: 'busy',
      name: 'Codex hyperneo 2',
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(desktop).not.toHaveBeenCalled();
  });

  test.each(['thread/compacted', 'item/completed'])(
    'compact waits for the idle thread confirmation via %s',
    async (method) => {
      let notify: (message: { method: string; params: unknown }) => void = () => {};
      const unsubscribe = vi.fn();
      const itemRecorded = Promise.withResolvers<void>();
      const call = vi.fn(async (request: string) => {
        if (request === 'thread/resume') return {};
        notify({ method, params: { threadId: 'busy', item: { type: 'contextCompaction' } } });
        notify({
          method: 'item/completed',
          params: { threadId: 'idle', item: { type: 'agentMessage' } },
        });
        notify({ method: 'turn/started', params: { threadId: 'idle', turn: { id: 'compact' } } });
        notify({ method, params: { threadId: 'idle', item: { type: 'contextCompaction' } } });
        itemRecorded.resolve();
        return {};
      });
      const connect = vi.fn(
        async (): Promise<CodexAppServer> => ({
          call,
          close: () => {},
          onNotification: (listener) => {
            notify = (message) => listener({ jsonrpc: '2.0', ...message });
            return unsubscribe;
          },
        })
      );
      const driver = adapter(0, '', connect);
      expect(driver.capabilities).toContain('compact');
      expect(await driver.compact!(ref('busy'), user)).toMatchObject({ ok: false, reason: 'busy' });
      expect(connect).not.toHaveBeenCalled();
      const compacting = driver.compact!(ref('idle'), user);
      await itemRecorded.promise;
      notify({
        method: 'turn/completed',
        params: { threadId: 'idle', turn: { id: 'other', status: 'completed' } },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unsubscribe).not.toHaveBeenCalled();
      notify({
        method: 'turn/completed',
        params: { threadId: 'idle', turn: { id: 'compact', status: 'completed' } },
      });
      expect(await compacting).toEqual({
        ok: true,
        value: { compacted: true, turnId: 'compact' },
      });
      expect(call).toHaveBeenCalledTimes(2);
      expect(call).toHaveBeenNthCalledWith(1, 'thread/resume', {
        threadId: 'idle',
        excludeTurns: true,
      });
      expect(call).toHaveBeenNthCalledWith(2, 'thread/compact/start', { threadId: 'idle' });
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }
  );

  test('reports a 30-minute prompt cache window from the last thread update', async () => {
    const driver = adapter();
    expect(await driver.cacheUntil!(ref('idle'))).toBe(NOW - 600_000 + 30 * 60_000);
    expect(await driver.cacheUntil!(ref('missing'))).toBeNull();
  });

  test('rename updates a busy thread through Codex without starting or interrupting a turn', async () => {
    const calls: unknown[] = [];
    const server: () => Promise<CodexAppServer> = async () => ({
      call: async (method, params) => {
        calls.push([method, params]);
        return {};
      },
      close: () => {},
    });
    const driver = adapter(0, '', undefined, undefined, '', { bootstrapServer: server });
    expect(await driver.rename!(ref('busy'), 'HyperNeo backend', user)).toEqual({
      ok: true,
      value: { renamed: true, title: 'HyperNeo backend' },
    });
    expect(calls).toEqual([['thread/name/set', { threadId: 'busy', name: 'HyperNeo backend' }]]);
    expect(spawned).toEqual([]);
  });

  test('rename refuses archived and missing Codex threads and reports API failure', async () => {
    const calls: string[] = [];
    const server: () => Promise<CodexAppServer> = async () => ({
      call: async (method) => {
        calls.push(method);
        throw new Error('rename refused');
      },
      close: () => {},
    });
    const driver = adapter(0, '', undefined, undefined, '', { bootstrapServer: server });
    expect(await driver.rename!(ref('missing'), 'ops', user)).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(await driver.rename!(ref('old'), 'ops', user)).toMatchObject({
      ok: false,
      reason: 'not_open',
    });
    expect(calls).toEqual([]);
    expect(await driver.rename!(ref('busy'), 'ops', user)).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      detail: 'rename refused',
    });
  });

  test.each([false, true])(
    'prepared queue refreshes future-turn sandbox defaults (refused=%s)',
    async (refused) => {
      const root = join(dir, 'prepared');
      mkdirSync(join(root, '.git'), { recursive: true });
      await prepareWorkerSandbox(root);
      const db = new Database(statePath);
      db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(root, 'idle');
      db.close();
      const calls: string[] = [];
      const driver = adapter(0, '', async () => ({
        call: async (method, params) => {
          calls.push(method);
          if (method === 'permissionProfile/list')
            return { data: [{ id: 'hyperneo-worker', allowed: true }] };
          if (method === 'thread/settings/update') {
            expect(params).toMatchObject({
              threadId: 'idle',
              permissions: 'hyperneo-worker',
            });
            if (refused) throw new Error('sandbox settings refused');
            return {};
          }
          expect(method).toBe('thread/queue/add');
          return { queuedSubmission: { id: 'sandboxed-queue' } };
        },
        close: () => {},
      }));
      try {
        const result = await driver.send!(ref('idle'), 'run local tests', user);
        expect(result).toMatchObject(
          refused
            ? {
                ok: false,
                reason: 'not_delivered',
                detail: 'thread/settings/update: Error: sandbox settings refused',
                notSent: true,
              }
            : { ok: true, value: { queuedSubmissionId: 'sandboxed-queue' } }
        );
        expect(calls).toEqual(
          refused
            ? ['permissionProfile/list', 'thread/settings/update']
            : ['permissionProfile/list', 'thread/settings/update', 'thread/queue/add']
        );
      } finally {
        await releaseWorkerSandbox(root);
      }
    }
  );

  test('prepared workers do not bypass a required policy refresh through offline CLI queueing', async () => {
    const root = join(dir, 'prepared');
    mkdirSync(join(root, '.git'), { recursive: true });
    await prepareWorkerSandbox(root);
    const db = new Database(statePath);
    db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(root, 'idle');
    db.close();
    const driver = adapter(
      0,
      '',
      async () => {
        throw new Error('offline');
      },
      undefined,
      'offline-queue'
    );
    try {
      expect(await driver.send!(ref('idle'), 'run local tests', user)).toMatchObject({
        ok: false,
        reason: 'unreachable',
      });
      expect(spawned).toEqual([]);
    } finally {
      await releaseWorkerSandbox(root);
    }
  });

  test('a refused worker profile surfaces as not_delivered instead of a raw error', async () => {
    const root = join(dir, 'prepared');
    mkdirSync(join(root, '.git'), { recursive: true });
    await prepareWorkerSandbox(root);
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(join(root, '.codex/config.toml'), '[experimental]\n');
    const detail = {
      thread: { id: 'idle', folder: root, rolloutPath: '', branch: null },
      roots: [],
    } as unknown as Parameters<typeof queueCodexMessage>[0];
    await expect(
      queueCodexMessage(
        detail,
        'run local tests',
        {
          desktopSocketPath: '',
          spawn: (() => {
            throw new Error('offline');
          }) as never,
          newId: () => 'n',
          desktopRunning: async () => false,
        } as never,
        'auto'
      )
    ).resolves.toMatchObject({ ok: false, reason: 'not_delivered' });
    await releaseWorkerSandbox(root).catch(() => {});
  });

  test.each(['native', 'cli'] as const)(
    'automatic queue restores purged prepared-worker runtime before dispatch: %s',
    async (route) => {
      const root = join(dir, 'prepared');
      mkdirSync(join(root, '.git'), { recursive: true });
      const env = workerSandboxPaths(root);
      const runtime = env.TMPDIR;
      const readyAtDispatch: boolean[] = [];
      const observe = () =>
        readyAtDispatch.push(
          Object.entries(env)
            .filter(([key]) => key !== 'CARGO_BUILD_BUILD_DIR')
            .every(([, value]) => existsSync(value)) && !existsSync(env.CARGO_BUILD_BUILD_DIR)
        );
      try {
        await prepareWorkerSandbox(root);
        rmSync(runtime, { recursive: true, force: true });
        const db = new Database(statePath);
        db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(root, 'idle');
        db.close();
        const driver = adapter(
          0,
          '',
          async () => ({
            call: async (method) => {
              if (method === 'permissionProfile/list')
                return { data: [{ id: 'hyperneo-worker', allowed: true }] };
              if (method === 'thread/settings/update') return {};
              expect(method).toBe('thread/queue/add');
              observe();
              if (route === 'cli') throw new Error('method not found (-32601)');
              return { queuedSubmission: { id: 'restored-queue' } };
            },
            close: () => {},
          }),
          undefined,
          'restored-queue',
          { onSpawn: observe }
        );
        expect(await driver.send!(ref('idle'), 'continue after idle', user)).toEqual({
          ok: true,
          value: {
            delivered: false,
            queuedSubmissionId: 'restored-queue',
            ...(route === 'native' ? { clientMessageId: 'abcd1234-0000' } : {}),
          },
        });
        expect(readyAtDispatch).toEqual(route === 'cli' ? [true, true] : [true]);
      } finally {
        rmSync(runtime, { recursive: true, force: true });
      }
    }
  );

  test('automatic queue routing logs the queue route without a steering-failure claim', async () => {
    const config = getLoggerConfig();
    configureLogger({ level: LogLevel.WARN, filter: ['*'], excludeFilter: [] });
    const events: string[] = [];
    const off = subscribeToStructuredLogs((event) => {
      if (event.message.startsWith('work.send route')) events.push(event.message);
    });
    try {
      const driver = adapter(0, '', async () => ({
        call: async () => ({ queuedSubmission: { id: 'native-queue' } }),
        close: () => {},
      }));
      await driver.send!(ref('idle'), 'routine next input', user);
      expect(events).toHaveLength(2);
      expect(events[0]).toContain('"path":"app-server"');
      expect(events[0]).toContain('"reason":"desktop_not_running"');
      expect(events[1]).toContain('"path":"queue"');
      expect(events[1]).toContain('"reason":"native_queue"');
    } finally {
      off();
      configureLogger(config);
    }
  });

  test('advertises separate messaging capabilities and queues natively without spawning', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    let closed = 0;
    const driver = adapter(0, '', async () => ({
      call: async (method, params) => {
        calls.push([method, params]);
        if (method === 'thread/turns/list') return { data: [] };
        return {
          queuedSubmission: {
            id: 'queue-1',
            input: params.input,
            clientUserMessageId: params.clientUserMessageId,
          },
        };
      },
      close: () => {
        closed++;
      },
    }));
    expect(driver.capabilities).toEqual(
      expect.arrayContaining(['steer', 'queue', 'withdraw', 'send', 'stop'])
    );
    for (const method of ['queue'] as const) {
      expect(await driver[method]!(ref('busy'), 'after this', user)).toEqual({
        ok: true,
        value: {
          delivered: false,
          queuedSubmissionId: 'queue-1',
          clientMessageId: 'abcd1234-0000',
        },
      });
    }
    expect(calls.filter(([method]) => method !== 'thread/turns/list')).toEqual(
      Array.from({ length: 1 }, () => [
        'thread/queue/add',
        {
          threadId: 'busy',
          clientUserMessageId: 'abcd1234-0000',
          input: [{ type: 'text', text: 'after this' }],
        },
      ])
    );
    expect(spawned).toEqual([]);
    expect(closed).toBe(1);
  });

  test.each(['NoActiveTurn', 'turn/steer: method not found (-32601)'])(
    'explicit steer refuses a turn that ended or cannot steer: %s',
    async (error) => {
      const driver = adapter(0, '', async () => ({
        call: async (method) => {
          if (method === 'thread/turns/list') return { data: [{ id: 't1', status: 'inProgress' }] };
          if (method === 'turn/steer') throw new Error(error);
          if (method === 'thread/resume') return { thread: { id: 'busy', turns: [] } };
          if (method === 'turn/start') return { turn: { id: 'new-turn' } };
          throw new Error('Must not queue');
        },
        close: () => {},
      }));
      expect(await driver.steer!(ref('busy'), 'now', user)).toMatchObject({
        ok: false,
        reason: 'not_delivered',
        detail: expect.stringContaining(error),
      });
    }
  );

  test('explicit steer never duplicates a server steer whose outcome is unknown; work.queue remains next-turn input', async () => {
    let queued = 0;
    const driver = adapter(0, '', async () => ({
      call: async (method) => {
        if (method === 'thread/turns/list') return { data: [{ id: 't1', status: 'inProgress' }] };
        if (method === 'turn/steer') throw new Error('connection closed');
        queued++;
        return { queuedSubmission: { id: 'q1' } };
      },
      close: () => {},
    }));
    expect(await driver.steer!(ref('busy'), 'now', user)).toMatchObject({
      ok: false,
      reason: 'not_delivered',
    });
    expect(queued).toBe(0);
    expect(await driver.queue!(ref('busy'), 'later', user)).toEqual({
      ok: true,
      value: { delivered: false, queuedSubmissionId: 'q1', clientMessageId: 'abcd1234-0000' },
    });
    expect(queued).toBe(1);
  });

  test('steers the active server turn even when the local rollout disagrees', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    let closed = false;
    const driver = adapter(0, '', async () => ({
      call: async (method, params) => {
        calls.push([method, params]);
        return method === 'thread/turns/list'
          ? {
              data: [{ id: 'server-turn', status: 'inProgress' }],
              nextCursor: null,
              backwardsCursor: null,
            }
          : { turnId: 'server-turn' };
      },
      close: () => {
        closed = true;
      },
    }));
    expect(await driver.steer!(ref('idle'), 'use the parser', user)).toEqual({
      ok: true,
      value: { delivered: true, steeredIntoTurnId: 'server-turn' },
    });
    expect(calls).toEqual([
      ['thread/turns/list', { threadId: 'idle', limit: 1 }],
      [
        'turn/steer',
        {
          threadId: 'idle',
          expectedTurnId: 'server-turn',
          input: [{ type: 'text', text: 'use the parser' }],
        },
      ],
    ]);
    expect(closed).toBe(true);
    expect(spawned).toEqual([]);
  });

  test('the pure steer admission selects only the latest active turn', () => {
    expect(admitCodexSteerTurn({ data: [{ id: 't1', status: 'inProgress' }] })).toEqual({
      value: 't1',
    });
    expect(
      admitCodexSteerTurn({
        data: [
          { id: 't2', status: 'completed' },
          { id: 't1', status: 'inProgress' },
        ],
      })
    ).toMatchObject({ reason: { reason: 'not_delivered' } });
  });

  test.each(['completed', 'interrupted', 'failed', 'missing'])(
    'never steers or queues without a running server turn: %s',
    async (status) => {
      const calls: string[] = [];
      const data = status === 'missing' ? [] : [{ id: 'server-turn', status }];
      expect(admitCodexSteerTurn({ data })).toMatchObject({ reason: { reason: 'not_delivered' } });
      const driver = adapter(0, '', async () => ({
        call: async (method) => {
          calls.push(method);
          return { data };
        },
        close: () => {},
      }));
      expect(await driver.steer!(ref('busy'), 'hi', user)).toMatchObject({
        ok: false,
        reason: 'not_delivered',
      });
      expect(calls).toEqual(['thread/turns/list']);
      expect(spawned).toEqual([]);
    }
  );

  test('a changed active turn rejects steering without retrying or queueing', async () => {
    const calls: string[] = [];
    let closed = false;
    const driver = adapter(0, '', async () => ({
      call: async (method) => {
        calls.push(method);
        if (method === 'thread/turns/list') return { data: [{ id: 't1', status: 'inProgress' }] };
        throw new Error('expected turn t1 but active turn is t2');
      },
      close: () => {
        closed = true;
      },
    }));
    expect(await driver.steer!(ref('busy'), 'hi', user)).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      detail: expect.stringContaining('active turn is t2'),
    });
    expect(calls).toEqual(['thread/turns/list', 'turn/steer']);
    expect(closed).toBe(true);
    expect(spawned).toEqual([]);
  });

  test.each(['withdrawn', 'delivered', 'steered', 'delivery-race'])(
    'withdraw returns a fact for %s',
    async (state) => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      let closed = false;
      const driver = adapter(0, '', async () => ({
        call: async (method, params) => {
          calls.push([method, params]);
          return method === 'thread/queue/list'
            ? {
                data: [
                  { id: 'unrelated' },
                  ...(['withdrawn', 'delivery-race'].includes(state)
                    ? [{ id: 'queue-1', input: [], clientUserMessageId: 'client-1' }]
                    : []),
                ],
              }
            : { deleted: state === 'withdrawn' };
        },
        close: () => {
          closed = true;
        },
      }));
      const withdrawn = state === 'withdrawn';
      expect(await driver.withdraw!(ref('busy'), 'queue-1', user)).toEqual({
        ok: true,
        value: {
          queuedSubmissionId: 'queue-1',
          withdrawn,
          ...(!withdrawn ? { reason: 'not_queued' } : {}),
        },
      });
      const deleted: [string, Record<string, unknown>] = [
        'thread/queue/delete',
        { threadId: 'busy', queuedSubmissionId: 'queue-1' },
      ];
      expect(calls).toEqual([
        ['thread/queue/list', { threadId: 'busy' }],
        ...(['withdrawn', 'delivery-race'].includes(state) ? [deleted] : []),
      ]);
      expect(closed).toBe(true);
      expect(spawned).toEqual([]);
    }
  );

  test.each(['requires experimentalApi capability', 'connection closed', 'queue add timed out'])(
    'never falls back to CLI for a possibly accepted queue request: %s',
    async (error) => {
      let closed = false;
      const driver = adapter(0, '', async () => ({
        call: async () => {
          throw new Error(error);
        },
        close: () => {
          closed = true;
        },
      }));
      expect(await driver.queue!(ref('busy'), 'hi', user)).toEqual({
        ok: false,
        reason: 'not_delivered',
        detail: `thread/queue/add: Error: ${error}`,
        clientMessageId: 'abcd1234-0000',
      });
      expect(spawned).toEqual([]);
      expect(closed).toBe(true);
    }
  );

  test.each(['queue', 'steer', 'withdraw'] as const)(
    'reports malformed %s responses as faults and closes the connection',
    async (method) => {
      let closed = false;
      const driver = adapter(0, '', async () => ({
        call: async () => ({ unexpected: true }),
        close: () => {
          closed = true;
        },
      }));
      expect(await driver[method]!(ref('busy'), 'id-or-message', user)).toMatchObject({
        ok: false,
        reason: 'not_delivered',
      });
      expect(closed).toBe(true);
      expect(spawned).toEqual([]);
    }
  );

  test.each(['steer', 'queue'] as const)(
    'marks native %s input as agent-originated',
    async (method) => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      const driver = adapter(0, '', async () => ({
        call: async (name, params) => {
          calls.push([name, params]);
          return name === 'thread/turns/list'
            ? { data: [{ id: 't1', status: 'inProgress' }] }
            : name === 'turn/steer'
              ? { turnId: 't1' }
              : { queuedSubmission: { id: 'q1' } };
        },
        close: () => {},
      }));
      expect(
        (
          await driver[method]!(ref('busy'), 'continue', {
            from: 'session:neo',
            caller: { source: 'internal', role: 'neo' },
          })
        ).ok
      ).toBe(true);
      expect(calls.at(-1)?.[1].input).toEqual([
        { type: 'text', text: 'continue\n[HyperNeo agent input]' },
      ]);
    }
  );

  test('withdraw surfaces a failed delete rather than claiming the message is no longer queued', async () => {
    let closed = false;
    const driver = adapter(0, '', async () => ({
      call: async (method) => {
        if (method === 'thread/queue/list') return { data: [{ id: 'q1' }] };
        throw new Error('delete refused');
      },
      close: () => {
        closed = true;
      },
    }));
    expect(await driver.withdraw!(ref('busy'), 'q1', user)).toEqual({
      ok: false,
      reason: 'not_delivered',
      detail: 'delete refused',
    });
    expect(closed).toBe(true);
  });

  test.each(['steer', 'withdraw'] as const)(
    'reports unavailable delivery for %s without shell fallback',
    async (method) => {
      const driver = adapter(0, '', () => Promise.reject(new Error('offline')));
      expect(await driver[method]!(ref('busy'), 'id-or-message', user)).toMatchObject({
        ok: false,
        reason: method === 'steer' ? 'not_delivered' : 'unreachable',
      });
      expect(spawned).toEqual([]);
    }
  );

  test.each(['queue'] as const)(
    'preserves CLI availability when %s cannot connect before submission',
    async (method) => {
      const driver = adapter(
        0,
        '',
        () => Promise.reject(new Error('connect ECONNREFUSED')),
        undefined,
        'offline-queue-id\n'
      );
      expect(await driver[method]!(ref('busy'), 'later', user)).toEqual({
        ok: true,
        value: { delivered: false, queuedSubmissionId: 'offline-queue-id' },
      });
      expect(spawned).toEqual([['codex', 'queue', '--thread=busy', '--message=later']]);
    }
  );

  test.each([false, true])(
    'concurrent sends never share the first consumed input receipt (identical: %s)',
    async (identical) => {
      const requests: Array<{ params: Record<string, unknown> }> = [];
      let next = 0;
      const driver = adapter(
        0,
        '',
        async () => ({
          call: async (method, params) => {
            expect(method).toBe('thread/queue/add');
            requests.push({ params });
            return { queuedSubmission: { id: `queue-${requests.length - 1}` } };
          },
          close: () => {},
        }),
        undefined,
        '',
        { newId: () => `client-${next++}` }
      );
      const prefix = 'same prefix '.repeat(20);
      const messages = [`${prefix} first`, `${prefix} ${identical ? 'first' : 'second'}`];
      const results = await Promise.all(
        messages.map((message) => driver.send!(ref('idle'), message, user))
      );
      const ids = (submission: string) => {
        const index = results.findIndex(
          (result) => result.ok && result.value.queuedSubmissionId === submission
        );
        return {
          sent: String(requests[Number(submission.slice(-1))].params.clientUserMessageId),
          kept: results[index]?.ok ? results[index].value.clientMessageId : undefined,
        };
      };
      for (const submission of ['queue-0', 'queue-1']) {
        const { sent, kept } = ids(submission);
        expect(kept).toBe(sent);
      }
      expect(new Set(results.map((r) => (r.ok ? r.value.clientMessageId : null))).size).toBe(2);
      expect(results.every((r) => r.ok && !r.value.delivered && !r.value.receipt)).toBe(true);
    }
  );

  test('CLI queue never attributes a concurrent matching input to an unrelated queue id', async () => {
    const driver = adapter(0, '', undefined, undefined, 'cli-queue', {
      onSpawn: () =>
        appendFileSync(
          join(dir, 'finished.jsonl'),
          `\n${heardAs('another-input', 'next task')}\n${saidAt('Another sender reply.')}`
        ),
    });
    expect(await driver.send!(ref('idle'), 'next task', user)).toEqual({
      ok: true,
      value: { delivered: false, queuedSubmissionId: 'cli-queue' },
    });
  });

  test('a previously delivered copy does not make a newly queued native input delivered', async () => {
    appendFileSync(join(dir, 'running.jsonl'), `\n${heardAs('older', 'next step')}`);
    const driver = adapter(0, '', async () => ({
      call: async () => ({ queuedSubmission: { id: 'still-queued' } }),
      close: () => {},
    }));
    expect(await driver.queue!(ref('busy'), 'next step', user)).toEqual({
      ok: true,
      value: {
        delivered: false,
        queuedSubmissionId: 'still-queued',
        clientMessageId: 'abcd1234-0000',
      },
    });
  });

  test('CLI queue acceptance does not reuse an earlier identical input as delivery evidence', async () => {
    appendFileSync(join(dir, 'finished.jsonl'), '\n' + heardAs('old-input', 'next task'));
    const driver = adapter(
      0,
      '',
      async () => ({
        call: async () => {
          throw new Error('method not found (-32601)');
        },
        close: () => {},
      }),
      undefined,
      'queued-cli-input'
    );
    expect(await driver.send!(ref('idle'), 'next task', user)).toEqual({
      ok: true,
      value: { delivered: false, queuedSubmissionId: 'queued-cli-input' },
    });
  });

  test('CLI compatibility preserves its queue id for withdrawal', async () => {
    expect(
      await adapter(0, '', undefined, undefined, 'queue-cli-1\n').queue!(ref('busy'), 'hi', user)
    ).toEqual({
      ok: true,
      value: { delivered: false, queuedSubmissionId: 'queue-cli-1' },
    });
    expect(spawned).toEqual([['codex', 'queue', '--thread=busy', '--message=hi']]);
  });

  test('message capabilities reject unknown or archived targets before connecting', async () => {
    let connected = false;
    const driver = adapter(0, '', async () => {
      connected = true;
      throw new Error('unexpected');
    });
    for (const method of ['steer', 'queue'] as const) {
      expect(await driver[method]!(ref('nope'), 'hi', user)).toMatchObject({
        ok: false,
        reason: 'not_found',
      });
      expect(await driver[method]!(ref('old'), 'hi', user)).toMatchObject({
        ok: false,
        reason: 'not_open',
      });
    }
    expect(await driver.withdraw!(ref('nope'), 'q1', user)).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(connected).toBe(false);
  });

  test.each([false, true])(
    'an undiscovered active writer accepts idle input through its queue (consumed: %s)',
    async (consumed) => {
      const queued: string[] = [];
      const driver = adapter(0, '', async () => ({
        call: async (method, params) => {
          if (method === 'thread/turns/list')
            return { data: [{ id: 'done', status: 'completed' }] };
          if (method === 'thread/resume')
            throw new Error(
              'thread/resume: {"code":-32600,"message":"thread idle already has an active writer"}'
            );
          if (method !== 'thread/queue/add') throw new Error('Must not start another writer');
          const text = (params.input as { text: string }[])[0].text;
          queued.push(text);
          if (consumed)
            appendFileSync(
              join(dir, 'finished.jsonl'),
              `\n${heardAs('msg_writer', text)}\n${saidAt('Received queued work.')}`
            );
          return { queuedSubmission: { id: 'writer-queue' } };
        },
        close: () => {},
      }));
      expect(await driver.send!(ref('idle'), 'continue saved work', user)).toEqual({
        ok: true,
        value: {
          delivered: false,
          queuedSubmissionId: 'writer-queue',
          clientMessageId: 'abcd1234-0000',
        },
      });
      expect(queued).toEqual(['continue saved work']);
      expect(spawned).toEqual([]);
    }
  );

  const appHeld = (method: string) => {
    const message =
      method === 'thread/resume' || method === 'thread/archive'
        ? 'thread idle already has an active writer'
        : 'thread not found: idle';
    const rejection = { code: -32600, message };
    return new CodexRequestError(`${method}: ${JSON.stringify(rejection)}`, rejection);
  };
  const appHeldRefusal = {
    ok: false,
    reason: 'not_delivered',
    detail: expect.stringContaining('The Codex app has this thread open'),
    notSent: true,
  } as const;

  test.each(['send', 'queue'] as const)(
    '%s to an idle thread the Codex app holds refuses plainly and queues nothing',
    async (verb) => {
      const calls: string[] = [];
      const driver = adapter(
        0,
        '',
        async () => ({
          call: async (method) => {
            calls.push(method);
            if (method === 'thread/loaded/list') return { data: [], nextCursor: null };
            throw appHeld(method);
          },
          close: () => {},
        }),
        undefined,
        '',
        { realServer: true }
      );
      expect(await driver[verb]!(ref('idle'), 'continue after compaction', user)).toEqual(
        appHeldRefusal
      );
      expect(calls).toEqual(['thread/loaded/list', 'thread/resume']);
      expect(spawned).toEqual([]);
    }
  );

  test.each(['send', 'queue'] as const)(
    'a prepared worker %s to an idle thread the Codex app holds refuses plainly and queues nothing',
    async (verb) => {
      const root = join(dir, 'prepared');
      mkdirSync(join(root, '.git'), { recursive: true });
      await prepareWorkerSandbox(root);
      const db = new Database(statePath);
      db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(root, 'idle');
      db.close();
      const calls: string[] = [];
      const driver = adapter(
        0,
        '',
        async () => ({
          call: async (method) => {
            calls.push(method);
            if (method === 'permissionProfile/list')
              return { data: [{ id: 'hyperneo-worker', allowed: true }] };
            if (method === 'thread/loaded/list') return { data: [], nextCursor: null };
            throw appHeld(method);
          },
          close: () => {},
        }),
        undefined,
        '',
        { realServer: true }
      );
      try {
        expect(await driver[verb]!(ref('idle'), 'run local tests', user)).toEqual(appHeldRefusal);
        expect(calls).toEqual(['permissionProfile/list', 'thread/loaded/list', 'thread/resume']);
        expect(spawned).toEqual([]);
      } finally {
        await releaseWorkerSandbox(root);
      }
    }
  );

  test('steering a turn the Codex app runs refuses plainly as not sent', async () => {
    const driver = adapter(0, '', async () => ({
      call: async (method) => {
        if (method === 'thread/turns/list')
          return { data: [{ id: 'active', status: 'inProgress' }] };
        throw appHeld(method);
      },
      close: () => {},
    }));
    expect(await driver.steer!(ref('idle'), 'answer the worker', user)).toEqual(appHeldRefusal);
  });

  test('archiving an idle thread the Codex app holds waits as busy and keeps its scratch', async () => {
    const root = join(dir, 'prepared');
    mkdirSync(join(root, '.git'), { recursive: true });
    const env = await prepareWorkerSandbox(root);
    const db = new Database(statePath);
    db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(root, 'idle');
    db.close();
    const calls: string[] = [];
    const driver = adapter(0, '', async () => ({
      call: async (method) => {
        calls.push(method);
        throw appHeld(method);
      },
      close: () => {},
    }));
    expect(await driver.archive!(ref('idle'), () => null)).toEqual({
      ok: false,
      reason: 'busy',
      detail: expect.stringContaining('The Codex app has this thread open'),
    });
    expect(calls).toEqual(['thread/archive']);
    expect(existsSync(env.TMPDIR)).toBe(true);
    await releaseWorkerSandbox(root);
  });

  test('compacting an idle thread the Codex app holds waits as busy', async () => {
    const call = vi.fn(async (method: string) => {
      throw appHeld(method);
    });
    const driver = adapter(0, '', async () => ({
      call,
      close: () => {},
      onNotification: () => () => {},
    }));
    expect(await driver.compact!(ref('idle'), user)).toEqual({
      ok: false,
      reason: 'busy',
      detail: expect.stringContaining('The Codex app has this thread open'),
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('thread/resume', { threadId: 'idle', excludeTurns: true });
  });

  test.each([0, 1])(
    'active-writer CLI queue returns its receipt or refusal: %s',
    async (exitCode) => {
      const driver = adapter(
        exitCode,
        'queue refused',
        async () => ({
          call: async (method) => {
            if (method === 'thread/turns/list') return { data: [] };
            if (method === 'thread/resume')
              throw new Error('thread idle already has an active writer');
            throw new Error('thread/queue/add: method not found (-32601)');
          },
          close: () => {},
        }),
        undefined,
        'writer-cli-queue\n'
      );
      expect(await driver.send!(ref('idle'), 'continue', user)).toEqual(
        exitCode === 0
          ? {
              ok: true,
              value: { delivered: false, queuedSubmissionId: 'writer-cli-queue' },
            }
          : { ok: false, reason: 'not_delivered', detail: 'queue refused' }
      );
      expect(spawned).toEqual([['codex', 'queue', '--thread=idle', '--message=continue']]);
    }
  );

  test('automatic agent input keeps its attribution when queued', async () => {
    let text = '';
    const driver = adapter(0, '', async () => ({
      call: async (method, params) => {
        expect(method).toBe('thread/queue/add');
        text = (params.input as { text: string }[])[0].text;
        return { queuedSubmission: { id: 'agent-queue' } };
      },
      close: () => {},
    }));
    const agent = {
      from: 'session:neo',
      caller: { source: 'internal' as const, role: 'neo' as const },
    };
    expect(await driver.send!(ref('idle'), 'new request', agent)).toEqual({
      ok: true,
      value: {
        delivered: false,
        queuedSubmissionId: 'agent-queue',
        clientMessageId: 'abcd1234-0000',
      },
    });
    expect(text).toBe('new request\n[HyperNeo agent input]');
    expect(spawned).toEqual([]);
  });

  test.each([
    'thread idle already has an active writer',
    'Cannot start: thread idle already has an active writer; retry later',
  ])(
    'a typed active-writer refusal remains retryable while a lost reply stays uncertain: %s',
    async (wording) => {
      const server = createServer();
      const sockets = new WebSocketServer({ server });
      const path = join(dir, 'refusal.sock');
      let refused = true;
      let accepted = 0;
      sockets.on('connection', (socket) =>
        socket.on('message', (bytes) => {
          const request = JSON.parse(String(bytes));
          if (request.id === undefined) return;
          if (request.method === 'thread/queue/add') {
            if (refused)
              socket.send(
                JSON.stringify({
                  id: request.id,
                  error: { code: -32600, message: wording },
                })
              );
            else {
              accepted++;
              socket.close();
            }
            return;
          }
          socket.send(
            JSON.stringify({
              id: request.id,
              result: request.method === 'thread/turns/list' ? { data: [] } : {},
            })
          );
        })
      );
      await new Promise<void>((resolve) => server.listen(path, resolve));
      const driver = adapter(0, '', () => connectCodexAppServer(path));
      try {
        expect(await driver.send!(ref('idle'), 'answer', user)).toMatchObject({
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringMatching(
            /^The Codex app has this thread open.*The app may have reverted after an update, so quit and reopen it or rerun `hyperneo codex-setup`\.$/
          ),
          notSent: true,
        });
        expect(accepted).toBe(0);
        refused = false;
        const unknown = await driver.send!(ref('idle'), 'answer', user);
        expect(unknown).toMatchObject({ ok: false, reason: 'not_delivered' });
        expect(unknown).not.toHaveProperty('notSent');
        expect(accepted).toBe(1);
      } finally {
        for (const socket of sockets.clients) socket.terminate();
        sockets.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );

  test.each(['thread/turns/list', 'turn/steer'])(
    'distinguishes a pre-send refusal from a lost acknowledgement at %s',
    async (phase) => {
      const accepted: string[] = [];
      const driver = adapter(0, '', async () => ({
        call: async (method, params) => {
          if (method === 'turn/steer') accepted.push(JSON.stringify(params.input));
          if (method === phase) throw new Error('Synthetic connection lost');
          if (method === 'thread/turns/list')
            return { data: [{ id: 'active', status: 'inProgress' }] };
          throw new Error(`Unexpected ${method}`);
        },
        close: () => {},
      }));
      const reply = await driver.steer!(ref('idle'), 'answer the worker', user);
      expect(reply).toMatchObject({ ok: false, reason: 'not_delivered' });
      if (phase === 'turn/steer') {
        expect(reply).not.toHaveProperty('notSent');
        expect(accepted).toHaveLength(1);
      } else {
        expect(reply).toHaveProperty('notSent', true);
        expect(accepted).toEqual([]);
      }
    }
  );

  test('send refuses archived threads and unavailable turn delivery', async () => {
    expect(await adapter().send?.(ref('old'), 'hi', user)).toMatchObject({
      ok: false,
      reason: 'not_open',
    });
    expect(
      await adapter(1, 'no such thread\n', async () => ({
        call: async () => {
          throw new Error('no such thread');
        },
        close: () => {},
      })).send?.(ref('idle'), 'hi', user)
    ).toMatchObject({
      ok: false,
      reason: 'not_delivered',
    });
    expect(spawned).toEqual([]);
  });
});
