import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createClaudeDesktopAdapter,
  type ClaudeLiveSession,
} from '../../../../src/lib/drivers/claude-desktop-adapter.ts';

const CUT = '2026-01-01T10:00:05.000Z';
const LATER = '2026-01-01T10:00:09.000Z';
const AFTER_START = '2999-01-01T00:00:00.000Z';
const ref = { adapter: 'claude-desktop', id: 'local_w' };
const row = (type: string, timestamp: string, message: object, extra: object = {}) => ({
  type,
  timestamp,
  uuid: `${type}-${timestamp}`,
  entrypoint: 'sdk-cli',
  message,
  ...extra,
});
const prompt = row('user', '2026-01-01T10:00:00.000Z', { content: 'Build it' });
const toolCall = (at = CUT, extra = {}) =>
  row(
    'assistant',
    at,
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] },
    extra
  );
const toolResult = (at: string) => row('user', at, { content: [{ type: 'tool_result' }] });
const endedAt = (at: string, extra = {}) =>
  row(
    'assistant',
    at,
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] },
    extra
  );
const ended = endedAt(CUT);
const note = '<task-notification><status>killed</status></task-notification>';
const queued = (operation: string, content?: string) => ({
  type: 'queue-operation',
  operation,
  timestamp: LATER,
  content,
});

describe('a Claude Desktop turn cut off by a daemon restart', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-cut-turn-'));
    mkdirSync(join(dir, 'sessions/a/s'), { recursive: true });
    mkdirSync(join(dir, 'projects/-work'), { recursive: true });
    writeFileSync(
      join(dir, 'sessions/a/s/local_w.json'),
      JSON.stringify({
        sessionId: 'local_w',
        cliSessionId: 'cli-w',
        cwd: '/work',
        title: 'Worker',
        isArchived: false,
        lastActivityAt: 1,
      })
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const cutAt = async (rows: object[], live: ClaudeLiveSession[] | Error = []) => {
    writeFileSync(
      join(dir, 'projects/-work/cli-w.jsonl'),
      rows.map((entry) => `${JSON.stringify(entry)}\n`).join('')
    );
    const status = await createClaudeDesktopAdapter({
      sessionsDir: join(dir, 'sessions'),
      projectsDir: join(dir, 'projects'),
      machine: 'laptop',
      liveSessions: async () => {
        if (live instanceof Error) throw live;
        return live;
      },
      spawn: () => {
        throw new Error('nothing may be spawned');
      },
      folderExists: () => true,
      makeFolder: () => {},
      homeDir: dir,
      helperDir: join(dir, 'claude-desktop-helper'),
      gitCheckout: async () => null,
      newId: () => 'unused',
      sleep: async () => {},
      now: Date.now,
    }).status!(ref);
    if (!status.ok) throw new Error(status.detail);
    return status.value.turnCutAt;
  };

  test.each([
    ['in a tool call', [prompt, toolCall()], CUT],
    ['before its first reply', [prompt], prompt.timestamp],
    ['after a tool result', [prompt, toolCall(), toolResult(LATER)], LATER],
    [
      'with its killed command reported just after this daemon started',
      [prompt, toolCall(), toolResult(AFTER_START)],
      AFTER_START,
    ],
    ['while it waited for a background command', [prompt, ended, queued('enqueue', note)], LATER],
  ])('is reported when it stopped %s', async (_name, rows, at) => {
    expect(await cutAt(rows)).toBe(Date.parse(at));
  });

  test.each([
    ['finished normally', [prompt, ended]],
    [
      'was compacted after it finished',
      [prompt, ended, row('user', LATER, { content: '<command-name>/compact</command-name>' })],
    ],
    [
      'was interrupted by the human',
      [prompt, toolCall(), row('user', LATER, { content: '[Request interrupted by user]' })],
    ],
    [
      'started after this daemon did',
      [row('user', AFTER_START, { content: 'Build it' }), toolCall(AFTER_START)],
    ],
    [
      'answered the end of its background command',
      [
        prompt,
        ended,
        queued('enqueue', note),
        queued('dequeue'),
        row('user', LATER, { content: note }),
        endedAt(LATER),
      ],
    ],
    ['finished with another message queued', [prompt, ended, queued('enqueue', 'Go on')]],
  ])('is not reported when the turn %s', async (_name, rows) => {
    expect(await cutAt(rows)).toBeUndefined();
  });

  test('is not reported while the worker still runs', async () => {
    expect(
      await cutAt([prompt, toolCall()], [{ sessionId: 'cli-w', status: 'busy', pid: 1 }])
    ).toBeUndefined();
  });

  test('is not reported while the running sessions cannot be listed', async () => {
    await expect(cutAt([prompt, toolCall()], new Error('timed out'))).rejects.toThrow('timed out');
  });
});

describe('a Claude Desktop turn cut off by an app restart', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-app-cut-'));
    mkdirSync(join(dir, 'sessions/a/s'), { recursive: true });
    mkdirSync(join(dir, 'projects/-work'), { recursive: true });
    writeFileSync(
      join(dir, 'sessions/a/s/local_w.json'),
      JSON.stringify({
        sessionId: 'local_w',
        cliSessionId: 'cli-w',
        cwd: '/work',
        title: 'Worker',
        isArchived: false,
        lastActivityAt: 1,
      })
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const app = { entrypoint: 'claude-desktop' };
  const asked = row('user', '2026-01-01T10:00:00.000Z', { content: 'Build it' }, app);
  const appTool = toolCall(CUT, app);
  const held = (startedAt?: string, status = 'idle'): ClaudeLiveSession[] => [
    {
      sessionId: 'cli-w',
      pid: 7,
      status,
      ...(startedAt ? { startedAt: Date.parse(startedAt) } : {}),
      ...(status === 'waiting' ? { prompt: { since: Date.parse(LATER) } } : {}),
    },
  ];
  const cutAt = async (rows: object[], live: ClaudeLiveSession[]) => {
    writeFileSync(
      join(dir, 'projects/-work/cli-w.jsonl'),
      rows.map((entry) => `${JSON.stringify(entry)}\n`).join('')
    );
    const status = await createClaudeDesktopAdapter({
      sessionsDir: join(dir, 'sessions'),
      projectsDir: join(dir, 'projects'),
      machine: 'laptop',
      liveSessions: async () => live,
      spawn: () => {
        throw new Error('nothing may be spawned');
      },
      folderExists: () => true,
      makeFolder: () => {},
      homeDir: dir,
      helperDir: join(dir, 'claude-desktop-helper'),
      gitCheckout: async () => null,
      newId: () => 'unused',
      sleep: async () => {},
      now: Date.now,
    }).status!(ref);
    if (!status.ok) throw new Error(status.detail);
    return status.value.turnCutAt;
  };

  test.each([
    ['no process holds the session', [asked, appTool], [], CUT],
    ['the process started after its last line', [asked, appTool], held(LATER), CUT],
    [
      'it waited for a background command and no process holds the session',
      [asked, endedAt(CUT, app), queued('enqueue', note)],
      [],
      LATER,
    ],
  ])('is reported when %s', async (_name, rows, live, at) => {
    expect(await cutAt(rows, live)).toBe(Date.parse(at));
  });

  test.each([
    ['the process that ran it is still there', [asked, appTool], held(prompt.timestamp)],
    ['the process start is unknown', [asked, appTool], held()],
    ['the session is busy in a new process', [asked, appTool], held(LATER, 'busy')],
    ['the session waits in a new process', [asked, appTool], held(LATER, 'waiting')],
    ['it finished normally', [asked, endedAt(CUT, app)], []],
    [
      'the human interrupted it',
      [asked, appTool, row('user', LATER, { content: '[Request interrupted by user]' }, app)],
      [],
    ],
  ])('is not reported when %s', async (_name, rows, live) => {
    expect(await cutAt(rows, live)).toBeUndefined();
  });
});
