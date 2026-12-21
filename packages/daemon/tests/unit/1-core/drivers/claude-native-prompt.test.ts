import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readClaudeCliStatus } from '../../../../src/lib/drivers/claude-cli-status.ts';
import {
  createClaudeDesktopAdapter,
  readLiveClaudeSessions,
} from '../../../../src/lib/drivers/claude-desktop-adapter.ts';
import { createClaudeDesktopPromptReader } from '../../../../src/storage/claude-desktop-prompts.ts';
import type { SpawnFn } from '../../../../src/lib/runtime-spawn/index.ts';

const SINCE = 1_797_000_000_000;
const PID = 4_100_001;
const waiting = { status: 'waiting', waitingFor: 'permission prompt' };
const prompt = {
  id: `claude-wait:${SINCE}`,
  at: SINCE,
  wait: SINCE,
  text: 'Claude Code is waiting for you in the app: permission prompt.',
  actions: [],
  answerInApp: true,
};

describe.each([
  ['claude-desktop', 'local_w', 'claude-desktop'],
  ['claude-code', 'cli-w', 'cli'],
])('a native prompt in %s', (adapter, id, entrypoint) => {
  let dir: string;
  let listed: object[] | null;
  const register = (changes: object | null) => {
    const path = join(dir, `registrations/${PID}.json`);
    if (!changes) return rmSync(path, { force: true });
    writeFileSync(
      path,
      JSON.stringify({
        pid: PID,
        sessionId: 'cli-w',
        procStart: 1,
        entrypoint,
        version: '2.1.345',
        ...changes,
      })
    );
  };
  const list = (changes: object) => {
    listed = [{ pid: PID, sessionId: 'cli-w', name: 'Worker', ...changes }];
  };
  const archive = (isArchived: boolean) =>
    writeFileSync(
      join(dir, 'sessions/a/s/local_w.json'),
      JSON.stringify({
        sessionId: 'local_w',
        cliSessionId: 'cli-w',
        cwd: '/work',
        title: 'Worker',
        isArchived,
        lastActivityAt: 1,
      })
    );
  const spawn: SpawnFn = () => ({
    stdout: new Response(JSON.stringify(listed ?? [])).body,
    stderr: null,
    exited: Promise.resolve(listed ? 0 : 1),
    exitCode: listed ? 0 : 1,
    kill: () => {},
  });
  const read = () => {
    const liveSessions = () => readLiveClaudeSessions(spawn, join(dir, 'registrations'));
    const deps = { machine: 'laptop', projectsDir: join(dir, 'projects'), liveSessions };
    return adapter === 'claude-code'
      ? readClaudeCliStatus({ adapter, id }, undefined, undefined, {
          ...deps,
          folder: async () => '/work',
        })
      : createClaudeDesktopAdapter({
          ...deps,
          sessionsDir: join(dir, 'sessions'),
          spawn,
          folderExists: () => true,
          makeFolder: () => {},
          homeDir: dir,
          helperDir: join(dir, 'helper'),
          gitCheckout: async () => null,
          newId: () => 'unused',
          sleep: async () => {},
          now: Date.now,
        }).status!({ adapter, id });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-native-prompt-'));
    for (const name of ['registrations', 'sessions/a/s', 'projects/-work'])
      mkdirSync(join(dir, name), { recursive: true });
    archive(false);
    list(waiting);
    register({ ...waiting, statusUpdatedAt: SINCE, startedAt: SINCE - 1 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('is a question to answer in the app, with no transcript to read', async () => {
    expect(await read()).toMatchObject({
      ok: true,
      value: { status: 'needs_you', waitingFor: 'permission prompt', turnQuestion: prompt },
    });
  });

  test('stays the same question until its status changes, then is a new one', async () => {
    register({ ...waiting, statusUpdatedAt: SINCE, updatedAt: SINCE + 60_000 });
    expect(await read()).toHaveProperty('value.turnQuestion.id', prompt.id);
    register({ ...waiting, waitingFor: 'plan approval', statusUpdatedAt: SINCE + 1 });
    expect(await read()).toMatchObject({
      value: {
        waitingFor: 'plan approval',
        turnQuestion: {
          id: `claude-wait:${SINCE + 1}`,
          text: 'Claude Code is waiting for you in the app: plan approval.',
        },
      },
    });
  });

  test('names no reason when Claude Code gives none', async () => {
    list({ status: 'waiting' });
    register({ status: 'waiting', statusUpdatedAt: SINCE });
    expect(await read()).toHaveProperty(
      'value.turnQuestion.text',
      'Claude Code is waiting for you in the app.'
    );
  });

  test('is not a question while a tool runs or after it ends', async () => {
    for (const [status, reported] of [
      ['busy', 'running'],
      ['idle', 'done'],
    ]) {
      list({ status });
      register({ status, statusUpdatedAt: SINCE + 1 });
      const result = await read();
      expect(result).toHaveProperty('value.status', reported);
      expect(result).not.toHaveProperty('value.turnQuestion');
    }
  });

  test.each([undefined, null, 'soon'])(
    'has no question when its status time is %p',
    async (statusUpdatedAt) => {
      register({ ...waiting, statusUpdatedAt });
      const result = await read();
      expect(result).toMatchObject({
        ok: true,
        value: { status: 'needs_you', waitingFor: 'permission prompt' },
      });
      expect(result).not.toHaveProperty('value.turnQuestion');
    }
  );

  test.each([
    ['is missing', null],
    ['says busy', { status: 'busy', statusUpdatedAt: SINCE + 1 }],
    ['has no status', {}],
  ])('is read again when its registration %s', async (_name, registration) => {
    register(registration);
    expect(await read()).toMatchObject({ ok: false, reason: 'busy' });
    register({ ...waiting, statusUpdatedAt: SINCE });
    expect(await read()).toMatchObject({ ok: true, value: { turnQuestion: prompt } });
  });

  test('is not reported as over when the live sessions cannot be read', async () => {
    listed = null;
    expect(await read()).toMatchObject({ ok: false, reason: 'not_delivered' });
  });

  if (adapter === 'claude-desktop')
    test('an archived session stays stopped whatever the live sessions say', async () => {
      archive(true);
      register(null);
      expect(await read()).toMatchObject({ ok: true, value: { status: 'stopped' } });
      listed = null;
      expect(await read()).toMatchObject({ ok: true, value: { status: 'stopped' } });
    });
});

describe('a prompt only the Claude app knows about', () => {
  const HOST = 'local_host';
  const REQUEST = '0e9ac1bd-dbbb-4d99-8262-d3adcc7ccb5b';
  const text =
    'Claude wants to use com.example.notes, Finder on your computer. Reason: Check the build.';
  let dir: string;
  let readPrompts: ReturnType<typeof createClaudeDesktopPromptReader>;
  const stamp = (at: number) => {
    const date = new Date(at);
    const two = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
  };
  const log = (line: string, at = SINCE) =>
    appendFileSync(join(dir, 'logs/main.log'), `${stamp(at)} [info] ${line}\n`);
  const raise = (id = REQUEST, at = SINCE, tool = 'computer:request_access', host = HOST) =>
    log(`Emitted tool permission request ${id} for ${tool} in session ${host}`, at);
  const register = (changes: object = {}) =>
    writeFileSync(
      join(dir, `registrations/${PID}.json`),
      JSON.stringify({
        pid: PID,
        sessionId: 'cli-w',
        hostSessionId: HOST,
        procStart: 1,
        entrypoint: 'claude-desktop',
        version: '2.1.353',
        status: 'busy',
        statusUpdatedAt: SINCE + 58,
        startedAt: SINCE - 60_000,
        ...changes,
      })
    );
  const call = (name: string, input: object) =>
    writeFileSync(
      join(dir, 'projects/-work/cli-w.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(SINCE).toISOString(),
        message: {
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 't1', name, input }],
        },
      })}\n`
    );
  const adapter = () => {
    const spawn: SpawnFn = () => ({
      stdout: new Response(`[${readFileSync(join(dir, `registrations/${PID}.json`), 'utf8')}]`)
        .body,
      stderr: null,
      exited: Promise.resolve(0),
      exitCode: 0,
      kill: () => {},
    });
    return createClaudeDesktopAdapter({
      machine: 'laptop',
      projectsDir: join(dir, 'projects'),
      sessionsDir: join(dir, 'sessions'),
      liveSessions: () => readLiveClaudeSessions(spawn, join(dir, 'registrations'), readPrompts),
      spawn,
      folderExists: () => true,
      makeFolder: () => {},
      homeDir: dir,
      helperDir: join(dir, 'helper'),
      gitCheckout: async () => null,
      newId: () => 'unused',
      sleep: async () => {},
      now: Date.now,
    });
  };
  const read = () => adapter().status!({ adapter: 'claude-desktop', id: HOST });
  const running = async () => {
    const result = await read();
    expect(result).toHaveProperty('value.status', 'running');
    expect(result).not.toHaveProperty('value.turnQuestion');
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-app-prompt-'));
    for (const name of ['registrations', 'sessions/a/s', 'projects/-work', 'logs'])
      mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(
      join(dir, `sessions/a/s/${HOST}.json`),
      JSON.stringify({ sessionId: HOST, cliSessionId: 'cli-w', cwd: '/work', title: 'Worker' })
    );
    register();
    call('mcp__computer-use__request_access', {
      apps: ['com.example.notes', 'Finder'],
      reason: 'Check the build.',
    });
    log('Starting app {', SINCE - 120_000);
    readPrompts = createClaudeDesktopPromptReader(join(dir, 'logs'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('is a question that names the app, although Claude Code says busy', async () => {
    raise();
    const expected = {
      ok: true,
      value: {
        status: 'needs_you',
        waitingFor: text,
        turnQuestion: {
          id: `claude-wait:${REQUEST}`,
          at: SINCE,
          wait: SINCE,
          text,
          actions: ['Allow', 'Deny'],
          answerInApp: true,
        },
      },
    };
    expect(await read()).toMatchObject(expected);
    expect(await read()).toMatchObject(expected);
    expect(await adapter().find({ includeClosed: false, limit: 5 })).toMatchObject([
      { work: [{ status: 'needs_you' }] },
    ]);
  });

  test.each([
    [
      'answered',
      `Received permission response for ${REQUEST}: once (tool: computer:request_access)`,
    ],
    ['cancelled', `Permission request ${REQUEST} for computer:request_access aborted`],
    ['lost in an app restart', 'Starting app {'],
  ])('is over once it is %s', async (_name, line) => {
    raise();
    expect(await read()).toHaveProperty('value.status', 'needs_you');
    log(line, SINCE + 5_000);
    await running();
  });

  test('is not taken from another session, an earlier process or an ended turn', async () => {
    raise(REQUEST, SINCE, 'computer:request_access', 'local_other');
    await running();
    raise();
    register({ startedAt: SINCE + 5_000 });
    await running();
    register({ status: 'idle' });
    expect(await read()).not.toHaveProperty('value.turnQuestion');
  });

  test('keeps the reason Claude Code gives when it does not say since when', async () => {
    register({ ...waiting, statusUpdatedAt: undefined });
    raise();
    expect(await read()).toMatchObject({
      value: { status: 'needs_you', waitingFor: 'permission prompt' },
    });
  });

  test('asks the next prompt after the first is answered', async () => {
    raise();
    raise('second', SINCE + 2_000, 'Bash');
    expect(await read()).toHaveProperty('value.turnQuestion.id', `claude-wait:${REQUEST}`);
    log(`Received permission response for ${REQUEST}: once (tool: computer:request_access)`);
    call('Bash', { command: 'make deploy' });
    expect(await read()).toMatchObject({
      value: {
        turnQuestion: {
          id: 'claude-wait:second',
          text: 'Claude wants permission to use Bash: {"command":"make deploy"}',
          actions: [],
        },
      },
    });
  });

  test('is a new question when the next prompt is raised in the same second', async () => {
    raise('first');
    const first = await read();
    log('Received permission response for first: once (tool: computer:request_access)');
    raise('second');
    const second = await read();
    expect(first).toHaveProperty('value.turnQuestion.id', 'claude-wait:first');
    expect(second).toHaveProperty('value.turnQuestion.id', 'claude-wait:second');
  });

  test('moves the synced session on, so the todo sweep reads it again', async () => {
    const synced = async () => (await adapter().sessions!())[0];
    raise('first');
    expect(await synced()).toMatchObject({ status: 'needs_you', lastActivityAt: SINCE });
    log('Received permission response for first: once (tool: computer:request_access)');
    raise('second', SINCE + 2_000);
    expect(await synced()).toMatchObject({ status: 'needs_you', lastActivityAt: SINCE + 2_000 });
  });

  test('is still found after the log rotates or the daemon restarts', async () => {
    raise();
    expect(await read()).toHaveProperty('value.status', 'needs_you');
    renameSync(join(dir, 'logs/main.log'), join(dir, 'logs/main1.log'));
    log('another line', SINCE + 1_000);
    expect(await read()).toHaveProperty('value.status', 'needs_you');
    readPrompts = createClaudeDesktopPromptReader(join(dir, 'logs'));
    expect(await read()).toHaveProperty('value.status', 'needs_you');
    appendFileSync(
      join(dir, 'logs/main.log'),
      `${stamp(SINCE)} [info] Permission request ${REQUEST}`
    );
    expect(await read()).toHaveProperty('value.status', 'needs_you');
    appendFileSync(join(dir, 'logs/main.log'), ' for computer:request_access aborted\n');
    await running();
  });

  test('does not stop the status read when there is no app log', async () => {
    rmSync(join(dir, 'logs'), { recursive: true });
    await running();
  });
});
