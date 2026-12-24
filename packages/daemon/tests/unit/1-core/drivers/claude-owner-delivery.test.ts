import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../../../../src/lib/drivers/claude-code-adapter';
import {
  createClaudeDesktopAdapter,
  readClaudeDesktopRecords,
  reuseLiveSessions,
  type ClaudeLiveSession,
  type ClaudeDesktopAdapterDeps,
} from '../../../../src/lib/drivers/claude-desktop-adapter';
import { claudeInboxFrame } from '../../../../src/lib/drivers/claude-inbox';
import { turnInput } from '../../../helpers/claude-turn-input';

const context = { from: 'session:synthetic-origin', caller: { source: 'rpc' as const } };
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-owner-delivery-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture(registered = false, overrides: Partial<ClaudeDesktopAdapterDeps> = {}) {
  const id = crypto.randomUUID(),
    inputId = crypto.randomUUID();
  const cwd = join(dir, 'workspace'),
    records = join(dir, 'desktop'),
    projects = join(dir, 'projects');
  const transcriptDir = join(projects, cwd.replace(/[/.]/g, '-'));
  for (const path of [cwd, join(records, 'account/scope'), transcriptDir])
    mkdirSync(path, { recursive: true });
  const transcript = join(transcriptDir, `${id}.jsonl`);
  writeFileSync(transcript, '');
  const record = {
    sessionId: `local_${id}`,
    cliSessionId: id,
    title: 'Synthetic target',
    cwd,
    permissionMode: 'auto',
  };
  if (registered)
    writeFileSync(join(records, `account/scope/local_${id}.json`), JSON.stringify(record));
  let live: ClaudeLiveSession[] = [
    { sessionId: id, owner: registered ? 'desktop' : 'cli', pid: 1234, status: 'busy' },
  ];
  let receiverClass = 'prompting';
  const frames: string[] = [],
    held: string[] = [],
    spawns: string[][] = [];
  const recordInput = (text: string, permissionMode?: string) =>
    appendFileSync(
      transcript,
      JSON.stringify({
        type: 'user',
        sessionId: id,
        ...(permissionMode ? { permissionMode } : {}),
        uuid: permissionMode ? crypto.randomUUID() : inputId,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: text },
      }) + '\n'
    );
  const sendInbox: NonNullable<ClaudeDesktopAdapterDeps['sendInbox']> = async (
    _,
    text,
    __,
    fromMode
  ) => {
    const frame = claudeInboxFrame(
      { sessionId: id, pid: 1234, socketPath: '/private/1234.sock', version: '2.1.302' },
      '/private/abc.sock',
      { messageId: inputId, inputId, text, fromMode }
    );
    frames.push(frame);
    if (frame.includes(`from-mode=\\"${receiverClass}\\"`)) recordInput(text);
    else held.push(text);
    return {
      ok: true,
      value: { delivered: false, unconfirmed: true, receipt: { executionId: id, inputId } },
    };
  };
  const desktopDeps: ClaudeDesktopAdapterDeps = {
    sessionsDir: records,
    projectsDir: projects,
    machine: 'synthetic',
    homeDir: dir,
    helperDir: join(dir, 'claude-desktop-helper'),
    liveSessions: async () => live,
    sendInbox,
    folderExists: () => true,
    makeFolder: () => {},
    newId: () => crypto.randomUUID(),
    now: Date.now,
    sleep: async () => {},
    searchChats: async () => [],
    spawn: (args) => {
      spawns.push(args);
      return {
        stdin: turnInput((message) => recordInput(message)),
        stdout: new Response('').body,
        stderr: new Response('').body,
        exited: Promise.resolve(0),
        exitCode: 0,
        kill: () => {},
      };
    },
    ...overrides,
  };
  const desktop = createClaudeDesktopAdapter(desktopDeps);
  const deps = {
    ...desktopDeps,
    desktopSessions: async () => new Set(registered ? [id] : []),
    desktopRecords: () => readClaudeDesktopRecords(records, new Map()),
    desktopSend: registered ? desktop.send : undefined,
  };
  const code = createClaudeCodeAdapter(deps),
    ref = { adapter: 'claude-code', id };
  return {
    id,
    ref,
    code,
    desktop,
    transcript,
    frames,
    held,
    spawns,
    live: (value: ClaudeLiveSession[]) => {
      live = value;
    },
    modeChange: (value: string) => {
      appendFileSync(
        transcript,
        JSON.stringify({ type: 'permission-mode', permissionMode: value, sessionId: id }) + '\n'
      );
      receiverClass = value === 'bypassPermissions' ? 'bypass' : 'prompting';
    },
    toolResult: () =>
      appendFileSync(
        transcript,
        JSON.stringify({
          type: 'user',
          sessionId: id,
          isSidechain: false,
          uuid: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_synthetic', content: 'ok' }],
          },
        }) + '\n'
      ),
    mode: (value: string) => {
      recordInput('Earlier turn', value);
      receiverClass = value === 'bypassPermissions' ? 'bypass' : 'prompting';
    },
  };
}

describe('createClaudeCodeAdapter owner-aware delivery', () => {
  test.each(['default', 'auto', 'plan', 'bypassPermissions'])(
    'plain CLI in %s receives without a permission hold',
    async (mode) => {
      const f = fixture();
      f.mode(mode);
      expect(await f.code.send!(f.ref, 'CLI delivery marker', context)).toMatchObject({ ok: true });
      expect(f.held).toEqual([]);
      expect(readFileSync(f.transcript, 'utf8')).toContain('CLI delivery marker');
      expect(f.spawns).toEqual([]);
    }
  );

  test('a background worker whose process line names no mode receives in the mode it runs in', async () => {
    const f = fixture();
    f.mode('auto');
    expect(await f.code.send!(f.ref, 'Background delivery marker', context)).toMatchObject({
      ok: true,
    });
    expect(f.held).toEqual([]);
    expect(readFileSync(f.transcript, 'utf8')).toContain('Background delivery marker');
  });

  test.each([
    ['auto', 'prompting'],
    ['bypassPermissions', 'bypass'],
  ])(
    'a worker in %s receives while its newest rows are tool results that state no mode',
    async (mode, sender) => {
      const f = fixture();
      f.mode(mode === 'auto' ? 'bypassPermissions' : 'auto');
      f.mode(mode);
      f.toolResult();
      f.toolResult();
      expect(await f.code.send!(f.ref, 'Busy worker marker', context)).toMatchObject({ ok: true });
      expect(f.held).toEqual([]);
      expect(f.frames).toHaveLength(1);
      expect(f.frames[0]).toContain(`from-mode=\\"${sender}\\"`);
    }
  );

  test('a mode change recorded after the last user turn wins over that turn', async () => {
    const f = fixture();
    f.mode('bypassPermissions');
    f.modeChange('default');
    f.toolResult();
    expect(await f.code.send!(f.ref, 'Changed mode marker', context)).toMatchObject({ ok: true });
    expect(f.held).toEqual([]);
    expect(f.frames[0]).toContain('from-mode=\\"prompting\\"');
  });

  test.each([
    ['an unrecognized newer mode', 'future-mode'],
    ['no stated mode', undefined],
  ])('tool results after %s still refuse the message', async (_, newest) => {
    const f = fixture();
    if (newest) {
      f.mode('auto');
      f.mode(newest);
    }
    f.toolResult();
    expect(await f.code.send!(f.ref, 'Never guess mode', context)).toMatchObject({
      ok: false,
      reason: 'unsupported',
      detail: expect.stringMatching(/receiver.*mode.*unknown/i),
    });
    expect(f.frames).toEqual([]);
  });

  test('registered live Desktop UUID uses the existing confirmed Desktop path', async () => {
    const f = fixture(true);
    expect(await f.code.send!(f.ref, 'Desktop delivery marker', context)).toMatchObject({
      ok: true,
      value: { delivered: true },
    });
    expect(f.held).toEqual([]);
    expect(readFileSync(f.transcript, 'utf8')).toContain('Desktop delivery marker');
    expect(f.spawns).toEqual([]);
  });

  test('an idle Desktop spare resumes a known worker once without queuing a copy', async () => {
    const f = fixture(true, { trustedWorker: async (id) => id === `local_${f.id}` });
    f.live([{ sessionId: f.id, owner: 'desktop', pid: 1234, status: 'idle', spare: true }]);
    expect(
      await f.desktop.send!({ adapter: 'claude-desktop', id: `local_${f.id}` }, 'Continue', context)
    ).toMatchObject({
      ok: true,
      value: { delivered: true },
    });
    expect(f.spawns).toHaveLength(1);
    expect(f.spawns[0]).toContain(f.id);
    expect(f.frames).toEqual([]);
  });

  test('a worker claimed by Desktop during the recheck uses its live inbox', async () => {
    const f = fixture(true, {
      trustedWorker: async () => true,
      liveSessionsCurrent: async (): Promise<ClaudeLiveSession[]> => [
        { sessionId: f.id, owner: 'desktop', pid: 1234, status: 'busy' },
      ],
    });
    f.live([{ sessionId: f.id, owner: 'desktop', pid: 1234, status: 'idle', spare: true }]);
    expect(
      await f.desktop.send!({ adapter: 'claude-desktop', id: `local_${f.id}` }, 'Continue', context)
    ).toMatchObject({ ok: true });
    expect(f.spawns).toEqual([]);
    expect(f.frames).toHaveLength(1);
  });

  test.each([true, false])(
    'a Desktop session that has not started yet gets nothing and says so (reply context: %s)',
    async (replies) => {
      const f = fixture(true);
      f.live([{ sessionId: f.id, owner: 'desktop', pid: 1234, status: 'idle', spare: true }]);
      const sent = await f.desktop.send!(
        { adapter: 'claude-desktop', id: `local_${f.id}` },
        'Unstarted Desktop marker',
        replies ? context : (undefined as never)
      );
      expect(sent).toMatchObject({
        ok: false,
        reason: 'not_delivered',
        notSent: true,
        detail: expect.stringContaining('has not started it'),
      });
      expect(f.frames).toEqual([]);
      expect(f.spawns).toEqual([]);
      expect(readFileSync(f.transcript, 'utf8')).toBe('');
    }
  );

  test('a Desktop session that has not started yet is started first and then gets the message once', async () => {
    const unstarted = { sessionId: '', owner: 'desktop', pid: 1234, status: 'idle' } as const;
    const started: string[] = [];
    const f = fixture(true, {
      startSession: async (id) => {
        started.push(id);
        const live: ClaudeLiveSession[] = [{ ...unstarted, sessionId: id }];
        f.live(live);
        return { value: live };
      },
    });
    f.live([{ ...unstarted, sessionId: f.id, spare: true }]);
    expect(
      await f.desktop.send!(
        { adapter: 'claude-desktop', id: `local_${f.id}` },
        'Started Desktop marker',
        context
      )
    ).toMatchObject({ ok: true, value: { delivered: true } });
    expect(started).toEqual([f.id]);
    expect(f.frames).toHaveLength(1);
    expect(f.spawns).toEqual([]);
    expect(readFileSync(f.transcript, 'utf8').match(/Started Desktop marker/g)).toHaveLength(1);
  });

  test('a Desktop session that could not be started gets nothing and says why', async () => {
    const f = fixture(true, {
      startSession: async () => ({
        reason: { ok: false, reason: 'not_delivered', detail: 'Synthetic start failure.' },
      }),
    });
    f.live([{ sessionId: f.id, owner: 'desktop', pid: 1234, status: 'idle', spare: true }]);
    expect(
      await f.desktop.send!(
        { adapter: 'claude-desktop', id: `local_${f.id}` },
        'Unstarted Desktop marker',
        context
      )
    ).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      notSent: true,
      detail: expect.stringContaining('Synthetic start failure.'),
    });
    expect(f.frames).toEqual([]);
    expect(f.spawns).toEqual([]);
  });

  test('registered stopped Desktop UUID reuses its existing headless send', async () => {
    const f = fixture(true);
    f.live([]);
    expect(await f.code.send!(f.ref, 'Stopped Desktop marker', context)).toMatchObject({
      ok: true,
      value: { delivered: true },
    });
    expect(f.frames).toEqual([]);
    expect(f.spawns).toHaveLength(1);
    expect(f.spawns[0]).toContain('--resume');
    expect(readFileSync(f.transcript, 'utf8')).toContain('Stopped Desktop marker');
  });

  test('send re-reads the listing instead of resuming a session Desktop just opened', async () => {
    let live: ClaudeLiveSession[] = [];
    const readers = reuseLiveSessions(
      async () => live,
      () => 0,
      60_000
    );
    const f = fixture(true, { liveSessions: readers.fresh });
    await readers.listed();
    live = [{ sessionId: f.id, owner: 'desktop', pid: 1234, status: 'busy' }];
    expect(
      await f.desktop.send!(
        { adapter: 'claude-desktop', id: `local_${f.id}` },
        'Fresh listing marker',
        context
      )
    ).toMatchObject({ ok: true, value: { delivered: true } });
    expect(f.spawns).toEqual([]);
    expect(readFileSync(f.transcript, 'utf8')).toContain('Fresh listing marker');
  });

  test('registered Desktop record with a CLI owner still matches the receiver class', async () => {
    const f = fixture(true);
    f.live([{ sessionId: f.id, owner: 'cli', pid: 1234, status: 'busy' }]);
    f.mode('auto');
    expect(
      await f.desktop.send!(
        { adapter: 'claude-desktop', id: `local_${f.id}` },
        'CLI owner marker',
        context
      )
    ).toMatchObject({ ok: true, value: { delivered: true } });
    expect(f.held).toEqual([]);
    expect(readFileSync(f.transcript, 'utf8')).toContain('CLI owner marker');
  });

  test.each([false, true])(
    'unknown CLI mode is a specific refusal without writing (registered: %s)',
    async (registered) => {
      const f = fixture(registered);
      if (registered) f.live([{ sessionId: f.id, owner: 'cli', pid: 1234, status: 'busy' }]);
      expect(await f.code.send!(f.ref, 'Never guess mode', context)).toMatchObject({
        ok: false,
        reason: 'unsupported',
        detail: expect.stringMatching(/receiver.*mode.*unknown/i),
      });
      expect(f.frames).toEqual([]);
      expect(f.spawns).toEqual([]);
    }
  );

  test.each(['zero', 'duplicate', 'unknown', 'wrong-id'])(
    '%s ownership cannot send or resume',
    async (kind) => {
      const f = fixture();
      if (kind === 'zero') f.live([]);
      if (kind === 'duplicate')
        f.live([
          { sessionId: f.id, owner: 'cli', pid: 1234, status: 'idle' },
          { sessionId: f.id, owner: 'cli', pid: 2345, status: 'idle' },
        ]);
      if (kind === 'unknown')
        f.live([{ sessionId: f.id, owner: 'unknown', pid: 1234, status: 'idle' }]);
      const ref = kind === 'wrong-id' ? { ...f.ref, id: `local_${f.id}` } : f.ref;
      expect(await f.code.send!(ref, 'Do not send', context)).toMatchObject({
        ok: false,
        reason: 'unreachable',
      });
      expect(f.frames).toEqual([]);
      expect(f.spawns).toEqual([]);
    }
  );
});
