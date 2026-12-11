import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readClaudeCliStatus } from '../../../../src/lib/drivers/claude-cli-status.ts';
import {
  createClaudeDesktopAdapter,
  readLiveClaudeSessions,
} from '../../../../src/lib/drivers/claude-desktop-adapter.ts';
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
