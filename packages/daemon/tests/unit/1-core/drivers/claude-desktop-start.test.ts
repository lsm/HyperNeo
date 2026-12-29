import type { WorkExecutionPreparer } from '../../../../src/lib/drivers/start-preparation';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { configureWorkerSandbox } from '../../../../src/lib/drivers/worker-sandbox';
import { workerWorkLocationsBrief } from '../../../../src/lib/work-locations';
import { turnInput } from '../../../helpers/claude-turn-input';
import { createNodeSpawn } from '../../../../src/lib/runtime-spawn/node-backend';
import { listProcesses } from '../../../../src/lib/process-watchdog';
import {
  createClaudeDesktopAdapter,
  launchInClaudeDesktop,
  selectClaudeStartFolder,
} from '../../../../src/lib/drivers/claude-desktop-adapter';

const user = { from: 'session:origin', caller: { source: 'rpc' as const } };
const place = { machine: 'laptop', folder: '/focus/dolmen', name: 'dolmen' };
const request = { place, title: 'Bigger font', message: 'Raise the body font to 16px.' };

describe('selectClaudeStartFolder', () => {
  const deps = { machine: 'laptop', folderExists: (folder: string) => folder === '/focus/dolmen' };
  const select = (at: Record<string, string>) =>
    selectClaudeStartFolder({ ...request, place: at as typeof place }, deps as never);

  test('needs an existing folder on this machine', async () => {
    expect(await select(place)).toEqual({ value: '/focus/dolmen' });
    expect(await select({ machine: 'laptop', name: 'Chats' })).toMatchObject({
      reason: { reason: 'invalid_place' },
    });
    expect(await select({ ...place, machine: 'imac' })).toMatchObject({
      reason: { reason: 'invalid_place' },
    });
    expect(await select({ ...place, folder: '/gone' })).toMatchObject({
      reason: {
        detail: '/gone does not exist. To start a new project there, pass createFolder: true.',
      },
    });
  });
});

describe('claude-desktop start', () => {
  let dir: string;
  let spawned: string[][];
  let cwds: (string | undefined)[];
  let clock: number;
  let effects: string[];
  let killed: string[];
  let inbox: string[];
  let handoffs: number;

  beforeEach(() => {
    configureWorkerSandbox(() => 'always');
    dir = mkdtempSync(join(tmpdir(), 'claude-start-'));
    place.folder = join(dir, 'workspace');
    mkdirSync(place.folder);
    spawned = [];
    cwds = [];
    clock = 1_000;
    effects = [];
    killed = [];
    inbox = [];
    handoffs = 0;
    vi.stubEnv('HYPERNEO_DATA_DIR', join(dir, 'data'));
    vi.stubEnv('HYPERNEO_WORKER_ROOT', join(dir, 'workers'));
    mkdirSync(join(dir, 'prepared/.git/info'), { recursive: true });
  });

  afterEach(() => {
    configureWorkerSandbox(() => 'off');
    place.folder = '/focus/dolmen';
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function adapter(
    options: {
      prepareExecution?: WorkExecutionPreparer;
      exit?: number;
      silent?: boolean;
      bootstrapIdentity?: boolean;
      checkout?: { repo: string; linked: boolean };
      permissionMode?: string;
      importedPermissionMode?: string;
      desktop?: 'imported' | 'never' | 'hung';
    } = {}
  ) {
    const live: {
      sessionId: string;
      pid: number;
      owner: 'desktop' | 'cli';
      status: string;
      name: string;
    }[] = [];
    const transcriptOf = (cwd: string) =>
      join(dir, 'projects', cwd.replace(/[/.]/g, '-'), 'u1.jsonl');
    return createClaudeDesktopAdapter({
      ...(options.permissionMode ? { permissionMode: () => options.permissionMode! } : {}),
      sessionsDir: join(dir, 'sessions'),
      prepareExecution: options.prepareExecution,
      projectsDir: join(dir, 'projects'),
      machine: 'laptop',
      liveSessions: async () => {
        effects.push('liveSessions');
        return live;
      },
      sendInbox: async (sessionId, message) => {
        inbox.push(message);
        const record = JSON.parse(
          readFileSync(join(dir, 'sessions/account/scope/local_u1.json'), 'utf8')
        ) as { cwd: string };
        appendFileSync(
          transcriptOf(record.cwd),
          `${JSON.stringify({ type: 'user', uuid: 'u-task', timestamp: '2026-10-18T20:01:00.000Z', message: { content: message } })}\n`
        );
        return {
          ok: true,
          value: { delivered: true, receipt: { executionId: sessionId, inputId: 'u-task' } },
        };
      },
      spawn: (args, spawnOptions) => {
        spawned.push(args);
        cwds.push(spawnOptions?.cwd);
        const code = args[1] === '-p' ? (options.exit ?? 0) : 0;
        const worktree = args[args.indexOf('--worktree') + 1];
        const cwd = args.includes('--worktree')
          ? join(spawnOptions?.cwd ?? '', '.claude', 'worktrees', worktree)
          : (spawnOptions?.cwd ?? '');
        if (args.includes('--worktree') && code === 0) mkdirSync(cwd, { recursive: true });
        const transcripts = join(dir, 'projects', cwd.replace(/[/.]/g, '-'));
        mkdirSync(transcripts, { recursive: true });
        const desktop = options.desktop ?? 'imported';
        if (args.includes('--desktop')) handoffs++;
        if (args.includes('--desktop') && desktop !== 'never') {
          const scope = join(dir, 'sessions/account/scope');
          mkdirSync(scope, { recursive: true });
          writeFileSync(
            join(scope, 'local_u1.json'),
            JSON.stringify({
              sessionId: 'local_u1',
              cliSessionId: 'u1',
              cwd,
              title: 'Bigger font',
              lastActivityAt: clock,
              permissionMode: options.importedPermissionMode ?? 'acceptEdits',
            })
          );
        }
        const recordTurn = (content: string) =>
          appendFileSync(
            join(transcripts, 'u1.jsonl'),
            `${JSON.stringify({
              type: 'user',
              uuid: 'u-open',
              timestamp: '2026-10-18T20:00:00.000Z',
              message: { content },
            })}\n`
          );
        const records = args[1] === '-p' && !code && !options.silent;
        if (records && spawnOptions?.stdin !== 'pipe') recordTurn(args.at(-1)!);
        if (args[1] === '-p' && options.bootstrapIdentity)
          appendFileSync(
            join(transcripts, 'u1.jsonl'),
            ['first-block', 'bootstrap']
              .map(
                (uuid) =>
                  JSON.stringify({
                    type: 'assistant',
                    uuid,
                    timestamp: '2026-10-18T20:00:01.000Z',
                    effort: 'medium',
                    perTurnEffort: 'medium',
                    message: {
                      id: 'shared-reply',
                      model: 'claude-opus-5-5',
                      content: [{ type: 'text', text: 'effort: low' }],
                      stop_reason: 'end_turn',
                    },
                  }) + '\n'
              )
              .join('')
          );
        return {
          stdin: turnInput((message) => records && recordTurn(message)),
          stdout: null,
          stderr: new Response(code ? 'no auth' : '').body,
          exited:
            args.includes('--desktop') && desktop === 'hung'
              ? new Promise<number>(() => {})
              : Promise.resolve(code),
          exitCode: code,
          kill: (signal?: string) => {
            killed.push(String(signal));
          },
        };
      },
      folderExists: () => {
        effects.push('folderExists');
        return true;
      },
      makeFolder: () => {
        effects.push('makeFolder');
      },
      homeDir: '/Users/test',
      helperDir: '/Users/test/helper',
      gitCheckout: async () => {
        effects.push('gitCheckout');
        return options.checkout ?? null;
      },
      newId: () => {
        effects.push('newId');
        return 'u1';
      },
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
  }

  test('starts on the requested model and effort instead of the login default', async () => {
    expect(
      await adapter().start!({ ...request, model: 'sonnet', effort: 'high' }, user)
    ).toMatchObject({ ok: true });
    const start = spawned[0];
    expect(start.slice(0, start.indexOf('--'))).toEqual(
      expect.arrayContaining(['--model', 'sonnet', '--effort', 'high'])
    );
  });

  test('B1 prepares, exits and imports before any actual task is dispatched', async () => {
    expect(await adapter().start!(request, user)).toMatchObject({
      ok: true,
      value: {
        ref: { adapter: 'claude-desktop', id: 'local_u1' },
        title: 'Bigger font',
        place,
        status: 'queued',
        permissionMode: 'acceptEdits',
        link: 'claude://claude.ai/epitaxy/local_u1',
      },
    });
    expect(spawned[0].slice(0, 8)).toEqual([
      'claude',
      '-p',
      '--session-id',
      'u1',
      '-n',
      'Bigger font',
      '--permission-mode',
      'auto',
    ]);
    expect(spawned[0]).not.toContain('--model');
    expect(spawned[0].at(-1)).not.toContain(request.message);
    expect(spawned[1]).toEqual([
      'script',
      '-q',
      '/dev/null',
      'claude',
      '--desktop',
      '--resume',
      'u1',
    ]);
    expect(inbox).toEqual([]);
  });

  test('uses the final row of a multi-row preparation reply for the turn ID and identity', async () => {
    const result = await adapter({ bootstrapIdentity: true }).start!(request, user);
    expect(result).toMatchObject({
      ok: true,
      value: {
        model: 'claude-opus-5-5',
        effort: 'medium',
        startedTurnId: 'bootstrap',
        identityObservation: { source: 'assistant-transcript', messageId: 'bootstrap' },
      },
    });
    expect(spawned.filter((args) => args[1] === '-p')).toHaveLength(1);
  });

  test('an input without a completed preparation turn supplies no turn id', async () => {
    const result = await adapter().start!(request, user);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.startedTurnId).toBeUndefined();
  });

  test('B1 refuses an unconfirmed import without running the task headlessly', async () => {
    expect(await adapter({ desktop: 'never' }).start!(request, user)).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      prepared: {
        ref: { adapter: 'claude-desktop', id: 'local_u1' },
        execution: { directory: place.folder },
      },
    });
    expect(spawned.every((args) => !args.includes(request.message))).toBe(true);
    expect(handoffs).toBe(1);
  });

  test('an adopted worker retains location env in project settings without launcher flags', async () => {
    configureWorkerSandbox(() => 'off');
    const directory = join(dir, 'adopted');
    mkdirSync(join(directory, '.claude'), { recursive: true });
    const path = join(directory, '.claude/settings.local.json');
    const retained = { env: { CUSTOM_SETTING: 'retained' }, permissions: { deny: ['Bash(rm *)'] } };
    writeFileSync(path, JSON.stringify(retained));
    mkdirSync(join(directory, '.git/info'), { recursive: true });
    const driver = adapter({
      prepareExecution: async () => ({ ok: true, value: { directory, release: async () => {} } }),
    });
    const started = await driver.start!(
      { ...request, preparation: { pack: 'coding', parameters: {} } },
      user
    );
    expect(started.ok).toBe(true);
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    expect(settings.env.HYPERNEO_WORKTREES).toBe(join(dir, 'workers/worktrees'));
    expect(settings.env.CUSTOM_SETTING).toBe('retained');
    expect(settings.permissions).toEqual(retained.permissions);
    expect(settings.sandbox).toBeUndefined();
    expect(settings.env.TMPDIR).toBeUndefined();
    expect(spawned.find((args) => args.includes('--desktop'))).toEqual([
      'script',
      '-q',
      '/dev/null',
      'claude',
      '--desktop',
      '--resume',
      'u1',
    ]);
  });

  test('a hung Desktop handoff has a bounded refusal and clears its timer', async () => {
    vi.useFakeTimers();
    try {
      const result = adapter({ desktop: 'hung' }).start!(request, user);
      await vi.waitFor(() => expect(handoffs).toBe(1));
      await vi.advanceTimersByTimeAsync(120_000);
      const refused = await result;
      expect(refused).toMatchObject({
        ok: false,
        reason: 'not_delivered',
        detail: expect.stringContaining('Desktop handoff failed'),
      });
      expect(refused).not.toHaveProperty('prepared');
      expect(killed).toEqual(['SIGKILL']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a real script handoff timeout terminates its separate-PTY child too', async () => {
    const pidFile = join(dir, 'owned-child.pid');
    let wrapperPid: number | undefined;
    let childPid: number | undefined;
    const nativeSpawn = createNodeSpawn();
    vi.useFakeTimers();
    try {
      const result = launchInClaudeDesktop('synthetic-hung', dir, {
        spawn: (_args, options) => {
          const command = `trap '' HUP; echo $$ > "${pidFile}"; exec sleep 300`;
          const child = nativeSpawn(
            process.platform === 'darwin'
              ? ['script', '-q', '/dev/null', '/bin/sh', '-c', command]
              : ['script', '-q', '-c', command, '/dev/null'],
            options
          );
          wrapperPid = child.pid;
          return child;
        },
      });
      await vi.waitFor(() => {
        childPid = Number(readFileSync(pidFile, 'utf8'));
      });
      const before = await listProcesses();
      expect(before.find((p) => p.pid === childPid)?.ppid).toBe(wrapperPid);
      await vi.advanceTimersByTimeAsync(120_000);
      vi.useRealTimers();
      expect(await result).not.toBe(0);
      await vi.waitFor(
        async () => {
          const remaining = await listProcesses();
          expect(
            remaining.some((p) => p.pid === childPid && !p.command.includes('<defunct>'))
          ).toBe(false);
        },
        { timeout: 2000 }
      );
    } finally {
      vi.useRealTimers();
      for (const pid of [childPid, wrapperPid]) {
        if (pid) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
      }
    }
  });

  test('a confirmed prepared session survives an unconfirmed import with a recoverable location', async () => {
    let released = 0;
    const driver = adapter({
      desktop: 'never',
      prepareExecution: async () => ({
        ok: true,
        value: {
          directory: join(dir, 'prepared'),
          release: async () => {
            released++;
          },
        },
      }),
    });
    const result = await driver.start!(
      { ...request, preparation: { pack: 'coding', parameters: {} } },
      user
    );
    expect(result).toMatchObject({
      ok: false,
      detail: expect.stringContaining(join(dir, 'prepared')),
    });
    expect(!result.ok && result.detail).toContain('local_u1');
    expect(released).toBe(0);
    expect(await driver.status!({ adapter: 'claude-desktop', id: 'local_u1' })).toMatchObject({
      ok: true,
    });
  });

  test('with the worker sandbox off, adoption persists env without enabling a sandbox', async () => {
    configureWorkerSandbox(() => 'off');
    const directory = join(dir, 'prepared');
    mkdirSync(join(directory, '.git/info'), { recursive: true });
    const driver = adapter({
      prepareExecution: async () => ({ ok: true, value: { directory, release: async () => {} } }),
    });
    expect(
      (await driver.start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user))
        .ok
    ).toBe(true);
    const persisted = JSON.parse(
      readFileSync(join(directory, '.claude/settings.local.json'), 'utf8')
    );
    expect(persisted.env.HYPERNEO_WORKTREES).toBe(join(dir, 'workers/worktrees'));
    expect(persisted.sandbox).toBeUndefined();
    const opening = spawned.find((args) => args.includes('--session-id'))!;
    const inline = JSON.parse(opening[opening.indexOf('--settings') + 1]);
    expect(inline.env.HYPERNEO_WORKTREES).toMatch(/worktrees$/);
    expect(inline.sandbox).toBeUndefined();
    expect(opening[opening.indexOf('--append-system-prompt') + 1]).toContain('HYPERNEO_WORKTREES');
  });

  test.each(['directory', 'settings'])(
    'an unsandboxed worker persists locations through a %s symlink',
    async (kind) => {
      configureWorkerSandbox(() => 'off');
      const directory = join(dir, 'prepared');
      const target = join(dir, 'dotfiles');
      mkdirSync(target);
      const settings = join(target, 'settings.local.json');
      writeFileSync(
        settings,
        JSON.stringify({ env: { CUSTOM: 'retained' }, permissions: { deny: ['Bash(rm *)'] } })
      );
      const link =
        kind === 'directory'
          ? join(directory, '.claude')
          : join(directory, '.claude/settings.local.json');
      if (kind === 'settings') mkdirSync(join(directory, '.claude'));
      symlinkSync(kind === 'directory' ? target : settings, link);
      const driver = adapter({
        prepareExecution: async () => ({ ok: true, value: { directory, release: async () => {} } }),
      });
      expect(
        await driver.start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user)
      ).toMatchObject({ ok: true });
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      const persisted = JSON.parse(readFileSync(settings, 'utf8'));
      expect(persisted.env.CUSTOM).toBe('retained');
      expect(persisted.env.HYPERNEO_WORKTREES).toBe(join(dir, 'workers/worktrees'));
      expect(persisted.permissions).toEqual({ deny: ['Bash(rm *)'] });
      expect(persisted.sandbox).toBeUndefined();
    }
  );

  test.each(['missing', 'existing'])(
    'failed in-place launch leaves %s project settings unchanged',
    async (state) => {
      configureWorkerSandbox(() => 'off');
      const path = join(place.folder, '.claude/settings.local.json');
      const original = '{ "env": { "CUSTOM": "retained" }, "permissions": { "deny": [] } }\n';
      if (state === 'existing') {
        mkdirSync(join(place.folder, '.claude'));
        writeFileSync(path, original);
      }
      const failed = await adapter({ exit: 1 }).start!({ ...request, inPlace: true }, user);
      expect(failed).toMatchObject({ ok: false, reason: 'not_delivered' });
      if (state === 'existing') expect(readFileSync(path, 'utf8')).toBe(original);
      else expect(existsSync(join(place.folder, '.claude'))).toBe(false);
      expect(spawned).toHaveLength(1);
    }
  );

  test.each([
    'file-claude',
    'invalid-json',
    '[]',
    '"text"',
    '42',
    'null',
    '{"env":[]}',
    '{"env":"text"}',
    '{"env":42}',
    '{"env":null}',
  ])(
    'location settings failure %s is typed before launch and releases preparation',
    async (layout) => {
      configureWorkerSandbox(() => 'off');
      const directory = join(dir, 'prepared');
      if (layout === 'file-claude') writeFileSync(join(directory, '.claude'), 'retained');
      else {
        mkdirSync(join(directory, '.claude'));
        writeFileSync(
          join(directory, '.claude/settings.local.json'),
          layout === 'invalid-json' ? 'not JSON' : layout
        );
      }
      let releases = 0;
      const driver = adapter({
        prepareExecution: async () => ({
          ok: true,
          value: {
            directory,
            release: async () => {
              releases++;
            },
          },
        }),
      });
      expect(
        await driver.start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user)
      ).toMatchObject({
        ok: false,
        reason: 'preparation_failed',
        detail: expect.stringContaining('work locations'),
      });
      expect(spawned).toEqual([]);
      expect(releases).toBe(1);
      expect(
        readFileSync(
          join(directory, layout === 'file-claude' ? '.claude' : '.claude/settings.local.json'),
          'utf8'
        )
      ).toBe(
        layout === 'file-claude' ? 'retained' : layout === 'invalid-json' ? 'not JSON' : layout
      );
    }
  );

  test('B1 accepts and reports the actual imported acceptEdits mode', async () => {
    expect(
      await adapter({
        permissionMode: 'bypassPermissions',
        importedPermissionMode: 'acceptEdits',
      }).start!(request, user)
    ).toMatchObject({
      ok: true,
      value: { permissionMode: 'acceptEdits', status: 'queued' },
    });
    expect(spawned.every((args) => !args.includes(request.message))).toBe(true);
    expect(inbox).toEqual([]);
  });

  test('the configured mode applies only to preparation; Desktop gets no flag', async () => {
    expect(await adapter({ permissionMode: 'acceptEdits' }).start?.(request, user)).toMatchObject({
      ok: true,
    });
    expect(spawned[0].slice(6, 8)).toEqual(['--permission-mode', 'acceptEdits']);
    expect(spawned[1].slice(4, 7)).toEqual(['--desktop', '--resume', 'u1']);
  });

  test('a requested permission mode replaces the configured one and reports what Desktop applied', async () => {
    const driver = adapter({ permissionMode: 'auto', importedPermissionMode: 'bypassPermissions' });
    expect(driver.permissionModes).toEqual(['bypassPermissions', 'auto', 'acceptEdits', 'default']);
    expect(
      await driver.start!({ ...request, permissionMode: 'bypassPermissions' }, user)
    ).toMatchObject({ ok: true, value: { permissionMode: 'bypassPermissions' } });
    expect(spawned[0].slice(6, 8)).toEqual(['--permission-mode', 'bypassPermissions']);
  });

  test('status finds the started session before Desktop registers it', async () => {
    const driver = adapter({ desktop: 'never' });
    const started = await driver.start?.(request, user);
    expect(started).toMatchObject({ ok: false, reason: 'not_delivered' });
    expect(
      await driver.status!({ adapter: 'claude-desktop', id: 'local_u1' }, undefined)
    ).toMatchObject({ ok: true, value: { ref: { id: 'local_u1' }, title: 'Bigger font' } });
  });

  test('only the Desktop worker brief tells it to attach a PR from another branch', async () => {
    const rule =
      "Open the PR on the session's own branch; if it was opened on another branch, immediately attach it by its URL with ccd_pr bind_pr. Then call ccd_pr set_monitor with that URL and auto_fix and address_comments set to true.";
    await adapter().start!(request, user);
    const opening = spawned.find((args) => args.includes('--session-id'))!;
    expect(opening[opening.indexOf('--append-system-prompt') + 1]).toContain(rule);
    expect(workerWorkLocationsBrief(dir)).not.toContain('ccd_pr');
  });

  test('only a real Desktop record enables links in find and status', async () => {
    const driver = adapter({ desktop: 'never' });
    const started = await driver.start!(request, user);
    const ref = { adapter: 'claude-desktop', id: 'local_u1' };
    const find = () => driver.find({ includeClosed: true, limit: 20 });
    expect(started.ok).toBe(false);
    const before = (await find())
      .flatMap((group) => group.work)
      .find((work) => work.ref.id === ref.id)!;
    expect(before.link).toBeUndefined();
    expect(before.watchHint).toContain('work.status');
    const pending = await driver.status!(ref);
    expect(pending.ok && pending.value.link).toBeUndefined();
    const scope = join(dir, 'sessions/account/scope');
    mkdirSync(scope, { recursive: true });
    writeFileSync(
      join(scope, 'local_u1.json'),
      JSON.stringify({
        sessionId: ref.id,
        cliSessionId: 'u1',
        cwd: place.folder,
        title: request.title,
        lastActivityAt: clock,
      })
    );
    const registered = (await find())
      .flatMap((group) => group.work)
      .find((work) => work.ref.id === ref.id)!;
    expect(registered.link).toBe('claude://claude.ai/epitaxy/local_u1');
    expect(registered.watchHint).toBeUndefined();
    const ready = await driver.status!(ref);
    expect(ready.ok && ready.value.link).toBe(registered.link);
  });

  test('uses the prepared directory for CLI creation and desktop without --worktree', async () => {
    const driver = adapter({
      prepareExecution: async () => ({
        ok: true,
        value: {
          directory: join(dir, 'prepared'),
          release: async () => {
            throw new Error('Live resource released');
          },
        },
      }),
    });
    await driver.start!(
      { ...request, preparation: { pack: 'coding', parameters: { target: 'dev' } } },
      user
    );
    expect(cwds).toEqual([join(dir, 'prepared'), join(dir, 'prepared')]);
    expect(spawned[0]).not.toContain('--worktree');
    expect(spawned[1]).not.toContain('--worktree');
  });

  test.each([{ exit: 1 }, { silent: true }])(
    'an unconfirmed Claude start keeps its prepared clone: %j',
    async (failure) => {
      let released = 0;
      const driver = adapter({
        ...failure,
        prepareExecution: async () => ({
          ok: true,
          value: {
            directory: join(dir, 'prepared'),
            release: async () => {
              released++;
            },
          },
        }),
      });
      const result = await driver.start!(
        { ...request, preparation: { pack: 'coding', parameters: { target: 'dev' } } },
        user
      );
      expect(result.ok).toBe(false);
      expect(released).toBe(0);
    }
  );

  test.each(['missing', 'unusable'])(
    'sibling starts preserve existing policies without recreating %s runtime roots',
    async (runtimeState) => {
      const main = join(dir, 'source');
      mkdirSync(main);
      const start = async (title: string) => {
        let destination = '';
        const result = await adapter({
          prepareExecution: async (_preparation, location) => {
            destination = location.destination;
            mkdirSync(join(destination, '.git/info'), { recursive: true });
            return { ok: true, value: { directory: destination, release: async () => {} } };
          },
        }).start!(
          {
            ...request,
            title,
            place: { ...place, folder: main },
            preparation: { pack: 'coding', parameters: {} },
          },
          user
        );
        expect(result.ok).toBe(true);
        return destination;
      };
      const first = await start('First worker');
      expect(first).toBe(join(dir, 'workers/claude-worktrees/source/u1'));
      const settingsPath = join(first, '.claude/settings.local.json');
      const initial = readFileSync(settingsPath, 'utf8');
      expect(JSON.parse(initial).sandbox).toMatchObject({
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        excludedCommands: [],
        filesystem: { allowWrite: expect.arrayContaining([first, join(first, '.git')]) },
      });
      expect(JSON.parse(initial).permissions).toMatchObject({
        allow: [`Edit(/${first}/**)`],
        deny: expect.arrayContaining([`Edit(/${main}/**)`]),
        disableBypassPermissionsMode: 'disable',
      });
      const sibling = join(dir, 'workers/claude-worktrees/source/second');
      mkdirSync(join(sibling, '.git/info'), { recursive: true });
      const retained = JSON.parse(initial);
      retained.env.SYNTHETIC_WORKER_HINT = 'keep';
      retained.sandbox.network.allowedDomains = ['synthetic.invalid'];
      writeFileSync(settingsPath, JSON.stringify(retained));
      const firstRuntime = retained.env.TMPDIR;
      rmSync(firstRuntime, { recursive: true, force: true });
      if (runtimeState === 'unusable') writeFileSync(firstRuntime, 'unrelated runtime');
      const secondDriver = adapter({
        prepareExecution: async () => ({
          ok: true,
          value: { directory: sibling, release: async () => {} },
        }),
      });
      expect(
        (
          await secondDriver.start!(
            {
              ...request,
              place: { ...place, folder: main },
              preparation: { pack: 'coding', parameters: {} },
            },
            user
          )
        ).ok
      ).toBe(true);
      const readPolicy = (root: string) =>
        JSON.parse(readFileSync(join(root, '.claude/settings.local.json'), 'utf8'));
      expect(existsSync(firstRuntime) && statSync(firstRuntime).isDirectory()).toBe(false);
      expect(readPolicy(first).env).toEqual(retained.env);
      expect(readPolicy(first).sandbox).toEqual(retained.sandbox);
      rmSync(firstRuntime, { recursive: true, force: true });
      expect(readPolicy(first).env.TMPDIR).not.toBe(readPolicy(sibling).env.TMPDIR);
      expect(readPolicy(first).env.XDG_CACHE_HOME).not.toBe(readPolicy(sibling).env.XDG_CACHE_HOME);
      expect(readPolicy(first).permissions.deny).toContain(`Edit(/${sibling}/**)`);
      expect(readPolicy(sibling).permissions.deny).toContain(`Edit(/${first}/**)`);
      expect(readPolicy(first).permissions.deny).not.toContain(`Edit(/${first}/**)`);
      expect(
        spawned
          .filter((args) => args.includes('--desktop'))
          .every((args) => args.join(' ') === 'script -q /dev/null claude --desktop --resume u1')
      ).toBe(true);
      const reloaded = adapter();
      expect((await reloaded.status!({ adapter: 'claude-desktop', id: 'local_u1' })).ok).toBe(true);
      expect(readPolicy(first).permissions.deny).toContain(`Edit(/${sibling}/**)`);
    }
  );

  test.each(['legacy', 'missing', 'corrupt'])(
    'resume repairs %s prepared-worker settings before launch',
    async (state) => {
      const directory = join(dir, 'prepared');
      const driver = adapter({
        prepareExecution: async () => ({ ok: true, value: { directory, release: async () => {} } }),
      });
      expect(
        (await driver.start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user))
          .ok
      ).toBe(true);
      const path = join(directory, '.claude/settings.local.json');
      const original = JSON.parse(readFileSync(path, 'utf8'));
      if (state === 'missing') rmSync(path);
      else
        writeFileSync(
          path,
          state === 'legacy' ? JSON.stringify({ permissions: original.permissions }) : '{broken'
        );
      expect(
        (
          await driver.send!(
            { adapter: 'claude-desktop', id: 'local_u1' },
            'Synthetic legacy resume',
            user
          )
        ).ok
      ).toBe(true);
      const repaired = JSON.parse(readFileSync(path, 'utf8'));
      expect(repaired.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
      expect(repaired.env.TMPDIR).toBe(original.env.TMPDIR);
      expect(spawned.at(-1)).toContain(path);
    }
  );

  test.each(['missing', 'corrupt'])(
    'a %s sibling policy does not block a new prepared start',
    async (state) => {
      const first = join(dir, 'prepared');
      const second = join(dir, 'sibling');
      mkdirSync(join(second, '.git/info'), { recursive: true });
      const start = async (directory: string) =>
        adapter({
          prepareExecution: async () => ({
            ok: true,
            value: { directory, release: async () => {} },
          }),
        }).start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user);
      expect((await start(first)).ok).toBe(true);
      const path = join(first, '.claude/settings.local.json');
      if (state === 'missing') rmSync(path);
      else writeFileSync(path, '{broken');
      expect((await start(second)).ok).toBe(true);
      const repaired = JSON.parse(readFileSync(path, 'utf8'));
      expect(repaired.sandbox.enabled).toBe(true);
      expect(repaired.env.TMPDIR).toBeTruthy();
    }
  );

  test('resuming a prepared worker recreates purged runtime directories and passes its policy', async () => {
    const directory = join(dir, 'prepared');
    const driver = adapter({
      prepareExecution: async () => ({ ok: true, value: { directory, release: async () => {} } }),
    });
    expect(
      (await driver.start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user))
        .ok
    ).toBe(true);
    const settings = join(directory, '.claude/settings.local.json');
    const runtime = JSON.parse(readFileSync(settings, 'utf8')).env.TMPDIR;
    rmSync(runtime, { recursive: true, force: true });
    expect(
      (await driver.send!({ adapter: 'claude-desktop', id: 'local_u1' }, 'Synthetic resume', user))
        .ok
    ).toBe(true);
    expect(existsSync(runtime)).toBe(true);
    expect(spawned.at(-1)).toContain(settings);
  });

  test('preparing from a linked checkout also protects its main repository', async () => {
    const main = join(dir, 'main');
    const source = join(dir, 'linked');
    const worker = join(dir, 'prepared');
    const result = await adapter({
      checkout: { repo: main, linked: true },
      prepareExecution: async () => ({
        ok: true,
        value: { directory: worker, release: async () => {} },
      }),
    }).start!(
      {
        ...request,
        place: { ...place, folder: source },
        preparation: { pack: 'coding', parameters: {} },
      },
      user
    );
    expect(result.ok).toBe(true);
    const policy = JSON.parse(readFileSync(join(worker, '.claude/settings.local.json'), 'utf8'));
    expect(policy.permissions.deny).toContain(`Edit(/${main}/**)`);
    expect(policy.permissions.deny).toContain(`Edit(/${source}/**)`);
  });

  test('a native-policy setup failure is visible and releases only the unused clone', async () => {
    let released = 0;
    const prepared = join(dir, 'prepared');
    mkdirSync(join(prepared, '.claude'));
    const settings = join(prepared, '.claude/settings.local.json');
    mkdirSync(settings);
    writeFileSync(join(settings, 'sentinel'), 'do not overwrite');
    const result = await adapter({
      prepareExecution: async () => ({
        ok: true,
        value: {
          directory: prepared,
          release: async () => {
            released++;
          },
        },
      }),
    }).start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user);
    expect(result).toMatchObject({
      ok: false,
      reason: 'preparation_failed',
      detail: expect.stringContaining('native write policy'),
    });
    expect(readFileSync(join(settings, 'sentinel'), 'utf8')).toBe('do not overwrite');
    expect(spawned).toEqual([]);
    expect(released).toBe(1);
  });

  test('a repository symlink cannot redirect policy creation outside its clone', async () => {
    const prepared = join(dir, 'prepared');
    const outside = join(dir, 'outside-config');
    mkdirSync(outside);
    symlinkSync(outside, join(prepared, '.claude'), 'dir');
    const result = await adapter({
      prepareExecution: async () => ({
        ok: true,
        value: { directory: prepared, release: async () => {} },
      }),
    }).start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user);
    expect(result).toMatchObject({
      ok: false,
      reason: 'preparation_failed',
      detail: expect.stringContaining('in-clone .claude'),
    });
    expect(spawned).toEqual([]);
    expect(() => readFileSync(join(outside, 'settings.local.json'))).toThrow();
  });

  test('failed preparation launches no Claude process', async () => {
    const driver = adapter({
      prepareExecution: async () => ({
        ok: false,
        reason: 'preparation_failed',
        detail: 'fetch failed',
      }),
    });
    expect(
      await driver.start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user)
    ).toMatchObject({ ok: false, reason: 'preparation_failed' });
    expect(spawned).toEqual([]);
  });

  test('opens work in a git repo in its own worktree and resumes it there', async () => {
    const directory = join(place.folder, '.claude/worktrees/neo-u1');
    const result = await adapter({ checkout: { repo: place.folder, linked: false } }).start?.(
      request,
      user
    );
    expect(result).toMatchObject({
      ok: true,
      value: { place, execution: { directory, machine: place.machine }, checkout: directory },
    });
    expect(spawned[0]).toContain('--worktree');
    expect(spawned[0]).toContain('neo-u1');
    expect(cwds).toEqual([place.folder, directory]);
  });

  test('keeps a shared non-coding home in place despite its Git parent', async () => {
    const result = await adapter({ checkout: { repo: '/focus', linked: false } }).start?.(
      { ...request, inPlace: true },
      user
    );
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty('value.checkout');
    expect(spawned[0]).not.toContain('--worktree');
    expect(cwds).toEqual([place.folder, place.folder]);
  });

  test('runs work in a folder that is already a linked worktree without making another', async () => {
    await adapter({ checkout: { repo: '/focus/main', linked: true } }).start?.(request, user);
    expect(spawned[0]).not.toContain('--worktree');
    expect(cwds).toEqual([place.folder, place.folder]);
  });

  test('stops when the first turn fails to start, without opening Desktop', async () => {
    expect(await adapter({ exit: 1 }).start?.(request, user)).toEqual({
      ok: false,
      reason: 'not_delivered',
      detail: 'no auth',
    });
    expect(spawned).toHaveLength(1);
  });

  test('reports a task that never reaches the transcript', async () => {
    expect(await adapter({ silent: true }).start?.(request, user)).toEqual({
      ok: false,
      reason: 'not_delivered',
      detail: 'the message did not appear in the session transcript',
    });
    expect(spawned).toHaveLength(1);
    expect(killed).toEqual([]);
  });
});
