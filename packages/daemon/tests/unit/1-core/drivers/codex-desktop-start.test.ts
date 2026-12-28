import { Database } from '../../../../src/storage/sqlite-compat.ts';
import type { WorkExecutionPreparer } from '../../../../src/lib/drivers/start-preparation';
import { CODEX_WORKER_INSTRUCTIONS } from '@hyperneo/prompts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureWorkerSandbox } from '../../../../src/lib/drivers/worker-sandbox';
import type { CodexAppServer } from '../../../../src/lib/drivers/codex-app-server';
import { vi } from 'vitest';
import * as sandbox from '../../../../src/lib/drivers/worker-sandbox';
import {
  type CodexSnapshot,
  codexStartReceipt,
  createCodexDesktopAdapter,
  startedThreadId,
} from '../../../../src/lib/drivers/codex-desktop-adapter';

let namingDir: string;
beforeEach(() => {
  namingDir = mkdtempSync(join(tmpdir(), 'codex-name-lock-'));
});
afterEach(() => rmSync(namingDir, { recursive: true, force: true }));

const NOW = Date.parse('2026-10-05T12:00:00.000Z');
const user = { from: 'user', caller: { source: 'rpc' as const } };
const place = { machine: 'laptop', folder: '/focus/dolmen', name: 'dolmen' };
const request = { place, title: 'Bigger font', message: 'Raise the body font to 16px.' };
const openingMessage = `${request.message}\n${CODEX_WORKER_INSTRUCTIONS}`;
const model = {
  id: 'sol-catalog-entry',
  model: 'gpt-6.1-sol',
  displayName: 'GPT-6.1 Sol',
  isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
};
const catalog = { data: [model], nextCursor: null };
const threadAccess = {
  approvalPolicy: 'never',
  sandbox: 'danger-full-access',
  projectId: 'project-1',
  developerInstructions: expect.stringContaining('HYPERNEO_WORKTREES'),
  config: {
    model_auto_compact_token_limit: 300_000,
    shell_environment_policy: {
      set: {
        BUN_INSTALL_CACHE_DIR: expect.stringMatching(/\/work\/builds\/.*\/bun-install-cache$/),
        HYPERNEO_WORKTREES: expect.stringMatching(/worktrees$/),
        HYPERNEO_BUILDS: expect.stringContaining('/work/builds/'),
        CARGO_BUILD_BUILD_DIR: expect.stringMatching(/\/work\/builds\/.*\/cargo-build$/),
      },
    },
  },
};
const turnAccess = { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } };

function adapter(
  server: Partial<CodexAppServer> | Error,
  folders = ['/focus/dolmen'],
  git: {
    threads?: CodexSnapshot['threads'];
    readState?: boolean;
    root?: string;
    roots?: Record<string, string>;
    exit?: number;
    linked?: boolean;
    prepareExecution?: WorkExecutionPreparer;
    shared?: CodexAppServer;
    desktopSocketPath?: string;
  } = {}
) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const projectFolders: string[] = [];
  const checkoutFolders: string[] = [];
  const spawned: Array<{ args: string[]; cwd?: string }> = [];
  let closed = false;
  const instance = createCodexDesktopAdapter({
    statePath: join(namingDir, 'state.sqlite'),
    readSnapshot: git.readState
      ? undefined
      : async () => ({ roots: [], folders: [], threads: git.threads ?? [] }),
    prepareExecution: git.prepareExecution,
    desktopSocketPath: git.desktopSocketPath,
    worktreesDir: '/codex/worktrees',
    machine: 'laptop',
    now: () => NOW,
    spawn: (args, options) => {
      spawned.push({ args, cwd: options?.cwd });
      const code = git.exit ?? 0;
      return {
        stdout: null,
        stderr: new Response(code ? 'fatal: already exists' : '').body,
        exited: Promise.resolve(code),
        exitCode: code,
        kill: () => {},
      };
    },
    appServer: async () => {
      const shared = git.shared;
      if (!shared) throw new Error('Shared daemon must not create desktop threads');
      return {
        ...shared,
        close: async () => {
          await shared.close();
          closed = true;
        },
      };
    },
    prepareDesktopProject: async (folder) => {
      projectFolders.push(folder);
      return 'project-1';
    },
    startDesktopTurn: async (threadId, params) => {
      expect(closed).toBe(true);
      expect(params.threadId).toBe(threadId);
      calls.push(['desktop/start-turn', params]);
      const started =
        server instanceof Error ? undefined : await server.call?.('desktop/start-turn', params);
      return (started as { turn?: { id?: string } } | undefined)?.turn?.id ?? 'turn-opening';
    },
    bootstrapServer: async () => {
      if (server instanceof Error) throw server;
      return {
        call: async (method, params) => {
          calls.push([method, params]);
          return server.call?.(method, params);
        },
        close: async () => {
          await server.close?.();
          closed = true;
        },
      };
    },
    folderExists: (folder) => folders.includes(folder),
    makeFolder: () => {},
    homeDir: '/Users/test',
    gitCheckout: async (folder) => {
      checkoutFolders.push(folder);
      const repo = git.roots?.[folder] ?? git.root;
      return repo ? { repo, linked: git.linked ?? false } : null;
    },
    newId: () => 'abcd1234-0000',
  });
  return { instance, calls, projectFolders, checkoutFolders, spawned, closed: () => closed };
}

describe('startedThreadId', () => {
  test('reads the id from thread/start in either shape', () => {
    expect(startedThreadId({ thread: { id: 'th1' } })).toBe('th1');
    expect(startedThreadId({ threadId: 'th2' })).toBe('th2');
    expect(startedThreadId({ thread: {} })).toBeNull();
    expect(startedThreadId(null)).toBeNull();
  });
});

const brief = (id: string, text: string) =>
  JSON.stringify({
    type: 'response_item',
    timestamp: '2026-10-05T12:00:01.000Z',
    payload: { type: 'message', role: 'user', id, content: [{ type: 'input_text', text }] },
  });

describe('codexStartReceipt', () => {
  test('receipts the brief by its user message id, skipping injected context', () => {
    const lines = [
      brief('msg_ctx', '<environment_context>cwd</environment_context>'),
      brief('msg_1', `${request.message}\n[HyperNeo agent input]`),
    ];
    expect(codexStartReceipt(lines, request.message, 'th1')).toEqual({
      executionId: 'th1',
      inputId: 'msg_1',
    });
    expect(codexStartReceipt(lines.slice(0, 1), request.message, 'th1')).toBeNull();
  });
});

describe('codex-desktop start receipt', () => {
  let dir = '';
  afterEach(() => {
    configureWorkerSandbox(() => 'off');
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  test('a started thread returns the receipt of its brief read from the rollout it reports', async () => {
    dir = mkdtempSync(join(tmpdir(), 'codex-start-'));
    const path = join(dir, 'rollout.jsonl');
    writeFileSync(path, brief('msg_7', openingMessage));
    const { instance } = adapter({
      call: async (method) =>
        method === 'model/list'
          ? catalog
          : method === 'thread/start'
            ? { thread: { id: 'th1', path } }
            : {},
    });
    expect(await instance.start?.(request, user)).toMatchObject({
      ok: true,
      value: { ref: { id: 'th1' }, receipt: { executionId: 'th1', inputId: 'msg_7' } },
    });
  });

  test('a thread with no readable rollout starts without a receipt', async () => {
    const { instance } = adapter({
      call: async (method) =>
        method === 'model/list'
          ? catalog
          : method === 'thread/start'
            ? { thread: { id: 'th1' } }
            : {},
    });
    const started = await instance.start?.(request, user);
    expect(started).toMatchObject({
      ok: true,
      value: { ref: { id: 'th1' }, startedTurnId: 'turn-opening' },
    });
    expect(started?.ok && 'receipt' in started.value).toBe(false);
  });
});

describe('codex-desktop start', () => {
  beforeEach(() => configureWorkerSandbox(() => 'always'));
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });
  test('unsandboxed workers receive shell locations and a location brief', async () => {
    configureWorkerSandbox(() => 'off');
    const { instance, calls } = adapter({
      call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}),
    });
    expect(await instance.start!(request, user)).toMatchObject({ ok: true });
    const opening = calls.find(([method]) => method === 'thread/start')![1];
    expect(opening.config).toMatchObject({
      shell_environment_policy: {
        set: { HYPERNEO_WORKTREES: expect.stringMatching(/worktrees$/) },
      },
    });
    expect(opening.developerInstructions).toContain('HYPERNEO_WORKTREES');
    expect(opening.developerInstructions).toContain(
      'For every Cargo command or script, host or cross, export CARGO_TARGET_DIR and CARGO_BUILD_BUILD_DIR together to job build paths.'
    );
    expect(opening.developerInstructions).toContain('-derivedDataPath');
    expect(opening.developerInstructions).toContain('Bun');
    expect(opening.developerInstructions).toContain('TMPDIR');
    expect(opening.sandbox).toBe('danger-full-access');
  });

  test('starts a worker thread that compacts mid-turn only at the 300k hard limit', async () => {
    const { instance, calls } = adapter({
      call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}),
    });
    expect(await instance.start!(request, user)).toMatchObject({ ok: true });
    const opening = calls.find(([method]) => method === 'thread/start')![1];
    expect(opening.config).toMatchObject({ model_auto_compact_token_limit: 300_000 });
  });

  test('tells a new Codex worker how to wait without short polls and book its own wake', async () => {
    const { instance, calls } = adapter({
      call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}),
    });
    expect(await instance.start!(request, user)).toMatchObject({ ok: true });
    expect(
      (
        calls.find(([method]) => method === 'desktop/start-turn')?.[1].input as { text: string }[]
      )[0].text
    ).toBe(
      `${request.message}\nPass yield_time_ms 30000 to exec_command; while it runs, wait with one empty write_stdin of yield_time_ms 60000 (give the enclosing wait call the same). It returns as soon as the command exits, so never poll in short steps.`
    );
  });

  test('surfaces a refused Full Access request without retrying with weaker permissions', async () => {
    const { instance, calls, closed } = adapter({
      call: async () => {
        throw new Error('Full Access disabled by policy');
      },
    });
    expect(await instance.start!(request, user)).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      detail: 'Full Access disabled by policy',
    });
    expect(calls).toEqual([['thread/start', { ...threadAccess, cwd: place.folder }]]);
    expect(closed()).toBe(true);
  });

  test('starts in the prepared location instead of another HEAD worktree and keeps its resource', async () => {
    dir = mkdtempSync(join(tmpdir(), 'codex-sandbox-'));
    mkdirSync(join(dir, '.git'));
    const prepared: unknown[] = [];
    let released = false;
    const { instance, calls, spawned } = adapter(
      {
        call: async () => ({
          thread: { id: 'fresh' },
          activePermissionProfile: { id: 'hyperneo-worker' },
        }),
      },
      undefined,
      {
        root: '/focus/dolmen',
        linked: true,
        prepareExecution: async (input, location) => {
          prepared.push({ input, location });
          return {
            ok: true,
            value: {
              directory: dir,
              release: async () => {
                released = true;
              },
            },
          };
        },
      }
    );
    const preparation = { pack: 'coding', parameters: { target: 'dev' } };
    expect(await instance.start!({ ...request, preparation }, user)).toMatchObject({ ok: true });
    expect(prepared).toEqual([
      {
        input: preparation,
        location: { directory: '/focus/dolmen', destination: '/codex/worktrees/abcd1234/dolmen' },
      },
    ]);
    expect(calls[0]).toMatchObject([
      'thread/start',
      {
        cwd: dir,
        permissions: 'hyperneo-worker',
        config: {
          permissions: {
            'hyperneo-worker': { filesystem: { [dir]: 'write', [join(dir, '.git')]: 'write' } },
          },
        },
      },
    ]);
    expect(calls.find(([name]) => name === 'desktop/start-turn')?.[1]).toMatchObject({
      permissions: 'hyperneo-worker',
    });
    expect(spawned).toEqual([]);
    expect(released).toBe(false);
  });

  test('an unconfirmed prepared profile keeps its clone and runtime without opening a turn', async () => {
    dir = mkdtempSync(join(tmpdir(), 'codex-unconfirmed-'));
    mkdirSync(join(dir, '.git'));
    const prepare = vi
      .spyOn(sandbox, 'prepareWorkerSandbox')
      .mockResolvedValue(sandbox.workerSandboxPaths(dir));
    const release = vi.spyOn(sandbox, 'releaseWorkerSandbox').mockResolvedValue();
    const persist = vi.spyOn(sandbox, 'persistCodexWorkerProfile').mockResolvedValue();
    let released = false;
    const { instance, calls, closed } = adapter(
      { call: async () => ({ thread: { id: 'unconfirmed' } }) },
      undefined,
      {
        prepareExecution: async () => ({
          ok: true,
          value: {
            directory: dir,
            release: async () => {
              released = true;
            },
          },
        }),
      }
    );
    try {
      expect(
        await instance.start!(
          { ...request, preparation: { pack: 'coding', parameters: { target: 'dev' } } },
          user
        )
      ).toMatchObject({
        ok: false,
        detail: 'Codex did not confirm the prepared worker permission profile.',
      });
      expect(calls.some(([method]) => method === 'thread/start')).toBe(true);
      expect(calls.some(([method]) => method === 'desktop/start-turn')).toBe(false);
      expect(released).toBe(false);
      expect(release).not.toHaveBeenCalled();
      expect(closed()).toBe(true);
    } finally {
      prepare.mockRestore();
      release.mockRestore();
      persist.mockRestore();
    }
  });

  test('with the default worker sandbox preference a prepared Codex start has full access', async () => {
    configureWorkerSandbox(() => 'off');
    dir = mkdtempSync(join(tmpdir(), 'codex-sandbox-'));
    mkdirSync(join(dir, '.git'));
    const { instance, calls } = adapter(
      { call: async () => ({ thread: { id: 'fresh' } }) },
      undefined,
      {
        root: '/focus/dolmen',
        linked: true,
        prepareExecution: async () => ({
          ok: true,
          value: { directory: dir, release: async () => {} },
        }),
      }
    );
    expect(
      await instance.start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user)
    ).toMatchObject({ ok: true });
    expect(calls[0]).toMatchObject(['thread/start', { cwd: dir, sandbox: 'danger-full-access' }]);
    expect(calls.find(([name]) => name === 'desktop/start-turn')?.[1]).toMatchObject({
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
    expect(existsSync(join(dir, '.git/hyperneo-worker-sandbox'))).toBe(false);
  });

  test('failed preparation creates no thread and a failed thread start keeps the prepared directory', async () => {
    dir = mkdtempSync(join(tmpdir(), 'codex-sandbox-'));
    mkdirSync(join(dir, '.git'));
    let released = false;
    for (const failedPreparation of [true, false]) {
      const { instance, calls, spawned } = adapter(
        {
          call: async () => {
            throw new Error('start failed');
          },
        },
        undefined,
        {
          prepareExecution: async () =>
            failedPreparation
              ? { ok: false, reason: 'preparation_failed', detail: 'fetch failed' }
              : {
                  ok: true,
                  value: {
                    directory: dir,
                    release: async () => {
                      released = true;
                    },
                  },
                },
        }
      );
      expect(
        await instance.start!({ ...request, preparation: { pack: 'coding', parameters: {} } }, user)
      ).toMatchObject({
        ok: false,
        reason: failedPreparation ? 'preparation_failed' : 'not_delivered',
      });
      expect(calls).toHaveLength(failedPreparation ? 0 : 1);
      expect(spawned).toEqual([]);
    }
    expect(released).toBe(false);
  });

  test('lists start candidates without opening a worker', async () => {
    const { instance, calls, closed } = adapter({ call: async () => catalog });
    expect(await instance.startModels?.()).toMatchObject([
      { id: model.model, efforts: ['medium'], isDefault: true },
    ]);
    expect(calls.map(([method]) => method)).toEqual(['model/list']);
    expect(closed()).toBe(true);
  });

  test('resolves an alias and returns the model confirmed by thread/start', async () => {
    const { instance, calls, closed } = adapter({
      call: async (method) =>
        method === 'model/list'
          ? catalog
          : method === 'thread/start'
            ? { thread: { id: 'th1' }, model: model.model }
            : {},
    });
    expect(await instance.start?.({ ...request, model: 'sol 6.1' }, user)).toMatchObject({
      ok: true,
      value: { model: 'gpt-6.1-sol', ref: { id: 'th1' }, status: 'running' },
    });
    expect(calls).toEqual([
      ['model/list', { limit: 100, includeHidden: false }],
      ['thread/start', { ...threadAccess, cwd: '/focus/dolmen', model: 'gpt-6.1-sol' }],
      ['thread/name/set', { threadId: 'th1', name: 'Codex dolmen 1' }],
      [
        'desktop/start-turn',
        {
          ...turnAccess,
          threadId: 'th1',
          input: [{ type: 'text', text: openingMessage, text_elements: [] }],
          model: model.model,
        },
      ],
    ]);
    expect(closed()).toBe(true);
  });

  test.each([undefined, 'sol 6.1'])('applies and confirms effort with model %s', async (name) => {
    const { instance, calls } = adapter({
      call: async (method) =>
        method === 'model/list'
          ? catalog
          : method === 'thread/start'
            ? { thread: { id: 'th1' }, model: model.model, reasoningEffort: 'medium' }
            : {},
    });
    expect(
      await instance.start?.({ ...request, model: name, effort: ' MEDIUM ' }, user)
    ).toMatchObject({
      ok: true,
      value: { model: model.model, effort: 'medium', status: 'running' },
    });
    expect(calls).toEqual([
      ['model/list', { limit: 100, includeHidden: false }],
      [
        'thread/start',
        {
          ...threadAccess,
          cwd: '/focus/dolmen',
          model: model.model,
          config: { ...threadAccess.config, model_reasoning_effort: 'medium' },
        },
      ],
      ['thread/name/set', { threadId: 'th1', name: 'Codex dolmen 1' }],
      [
        'desktop/start-turn',
        {
          ...turnAccess,
          threadId: 'th1',
          input: [{ type: 'text', text: openingMessage, text_elements: [] }],
          model: model.model,
          effort: 'medium',
        },
      ],
    ]);
  });

  test('injects confirmed identity into the first task input', async () => {
    const { instance, calls } = adapter({
      call: async (method) =>
        method === 'model/list'
          ? catalog
          : method === 'thread/start'
            ? { thread: { id: 'th1' }, model: model.model, reasoningEffort: 'medium' }
            : {},
    });
    const result = await instance.start!({ ...request, provenance: true }, user);
    expect(result.ok).toBe(true);
    const turn = calls.find(([name]) => name === 'desktop/start-turn')![1];
    expect(turn.input).toEqual([
      {
        type: 'text',
        text: expect.stringContaining('Agent: gpt-6.1-sol (effort: medium) via Codex'),
        text_elements: [],
      },
    ]);
  });

  test('rejects unsupported effort before preparing work', async () => {
    const { instance, calls, spawned, closed } = adapter(
      { call: async () => catalog },
      ['/focus/dolmen'],
      { root: '/focus/dolmen' }
    );
    expect(
      await instance.start?.({ ...request, model: model.model, effort: 'ultra' }, user)
    ).toMatchObject({
      ok: false,
      reason: 'unsupported_effort',
    });
    expect(calls.map(([method]) => method)).toEqual(['model/list']);
    expect(spawned).toEqual([]);
    expect(closed()).toBe(true);
  });

  test.each([undefined, null, '', ' ', 42, 'high'])(
    'refuses an unconfirmed effort receipt: %s',
    async (reported) => {
      const { instance, calls, closed } = adapter({
        call: async (method) =>
          method === 'model/list'
            ? catalog
            : { thread: { id: 'th1' }, model: model.model, reasoningEffort: reported },
      });
      expect(await instance.start?.({ ...request, effort: 'medium' }, user)).toMatchObject({
        ok: false,
        reason: 'not_delivered',
        detail: expect.stringContaining('confirm effort'),
      });
      expect(calls.map(([method]) => method)).toEqual(['model/list', 'thread/start']);
      expect(closed()).toBe(true);
    }
  );

  test('reports effective default effort without overriding or inventing it', async () => {
    for (const reported of ['high', null]) {
      const { instance, calls } = adapter({
        call: async (method) =>
          method === 'thread/start'
            ? { thread: { id: 'th1' }, model: 'configured-default', reasoningEffort: reported }
            : {},
      });
      const result = await instance.start?.(request, user);
      expect(result?.ok).toBe(true);
      expect(result?.ok && result.value.effort).toBe(reported ?? undefined);
      expect(calls[0]).toEqual(['thread/start', { ...threadAccess, cwd: '/focus/dolmen' }]);
      expect(calls.some(([method]) => method === 'model/list')).toBe(false);
    }
  });

  test('records an effective default model without querying or overriding the catalog', async () => {
    const { instance, calls } = adapter({
      call: async (method) =>
        method === 'thread/start' ? { thread: { id: 'th1' }, model: 'configured-default' } : {},
    });
    expect(await instance.start?.(request, user)).toMatchObject({
      ok: true,
      value: { model: 'configured-default' },
    });
    expect(calls[0]).toEqual(['thread/start', { ...threadAccess, cwd: '/focus/dolmen' }]);
    expect(calls.some(([method]) => method === 'model/list')).toBe(false);
  });

  for (const [name, data] of [
    ['missing', []],
    ['hidden', [{ ...model, hidden: true }]],
    ['ambiguous', [model, { ...model, id: 'other', model: 'other', displayName: 'sol 6.1' }]],
  ] as const) {
    test(`refuses a ${name} model before creating a worktree or thread`, async () => {
      const { instance, calls, spawned, closed } = adapter(
        { call: async () => ({ data, nextCursor: null }) },
        ['/focus/dolmen'],
        { root: '/focus/dolmen' }
      );
      expect(await instance.start?.({ ...request, model: 'sol 6.1' }, user)).toMatchObject({
        ok: false,
        reason: 'unsupported_model',
      });
      expect(calls.map(([method]) => method)).toEqual(['model/list']);
      expect(spawned).toEqual([]);
      expect(closed()).toBe(true);
    });
  }

  test('cannot start work when the model catalog is unavailable', async () => {
    const { instance, calls, spawned, closed } = adapter(
      {
        call: async () => {
          throw new Error('catalog offline');
        },
      },
      ['/focus/dolmen'],
      { root: '/focus/dolmen' }
    );
    expect(await instance.start?.({ ...request, model: model.model }, user)).toMatchObject({
      ok: false,
      reason: 'unreachable',
    });
    expect(calls.map(([method]) => method)).toEqual(['model/list']);
    expect(spawned).toEqual([]);
    expect(closed()).toBe(true);
  });

  for (const reported of [undefined, null, '', ' ', 42, 'gpt-6-astra']) {
    test(`does not send the first turn for an unconfirmed model receipt: ${reported}`, async () => {
      const { instance, calls, spawned, closed } = adapter(
        {
          call: async (method) =>
            method === 'model/list' ? catalog : { thread: { id: 'th1' }, model: reported },
        },
        ['/focus/dolmen'],
        { root: '/focus/dolmen' }
      );
      const result = await instance.start?.({ ...request, model: model.model }, user);
      expect(result).toMatchObject({ ok: false, reason: 'not_delivered' });
      expect(result && !result.ok && result.detail).toContain(
        'Thread th1 was created without its first turn.'
      );
      expect(calls.map(([method]) => method)).toEqual(['model/list', 'thread/start']);
      expect(spawned.map(({ args }) => args.slice(0, 3))).toEqual([['git', 'worktree', 'add']]);
      expect(closed()).toBe(true);
    });
  }

  test.each([undefined, 'unavailable'])(
    'prepares an authorized missing folder only after configuration admission: %s',
    async (requestedModel) => {
      const dir = mkdtempSync(join(tmpdir(), 'codex-folder-admission-'));
      const folder = join(dir, 'new-folder');
      try {
        const { instance } = adapter(
          {
            call: async (method) =>
              method === 'model/list' ? { data: [model] } : { thread: { id: 'th1' } },
          },
          []
        );
        const result = await instance.start!(
          {
            ...request,
            place: { ...place, folder },
            ...(requestedModel ? { model: requestedModel } : {}),
            prepareFolder: () => {
              mkdirSync(folder);
              return { value: folder };
            },
          },
          user
        );
        expect(result).toMatchObject({ ok: !requestedModel });
        expect(existsSync(folder)).toBe(!requestedModel);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test('refuses an explicit title already used by a live project thread', async () => {
    const { instance, calls } = adapter({ call: async () => ({}) }, undefined, {
      threads: [
        {
          id: 'existing',
          title: 'Codex dolmen 1',
          folder: place.folder,
          archived: 0,
          updatedAt: NOW,
        },
      ],
    });
    expect(
      await instance.start!({ ...request, sessionTitle: 'Codex dolmen 1' }, user)
    ).toMatchObject({ ok: false, detail: expect.stringContaining('already in use') });
    expect(calls.some(([method]) => method === 'thread/start')).toBe(false);
  });

  test('a failed thread creation releases its generic naming lock', async () => {
    let attempts = 0;
    const { instance } = adapter({
      call: async (method) => {
        if (method === 'thread/start') {
          if (++attempts === 1) throw new Error('Synthetic creation failure');
          return { thread: { id: 'recovered' } };
        }
        return {};
      },
    });
    expect(await instance.start!(request, user)).toMatchObject({ ok: false });
    expect(await instance.start!(request, user)).toMatchObject({
      ok: true,
      value: { title: 'Codex dolmen 1' },
    });
  });

  test.each([undefined, 'Codex dolmen 1'])(
    'overlapping starts serialize naming with explicit title %s',
    async (sessionTitle) => {
      const threads: CodexSnapshot['threads'] = [];
      let started = 0;
      let entered!: () => void;
      const firstNaming = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { instance } = adapter(
        {
          call: async (method, params) => {
            if (method === 'thread/start') return { thread: { id: `th${++started}` } };
            if (method === 'thread/name/set') {
              if (params.threadId === 'th1') {
                entered();
                await hold;
              }
              threads.push({
                id: String(params.threadId),
                title: String(params.name),
                folder: place.folder,
                archived: 0,
                updatedAt: NOW,
              });
            }
            return {};
          },
        },
        undefined,
        { threads }
      );
      const first = instance.start!({ ...request, sessionTitle }, user);
      await firstNaming;
      const second = instance.start!(request, user);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      const results = await Promise.all([first, second]);
      expect(results.map((result) => result.ok && result.value.title)).toEqual([
        'Codex dolmen 1',
        'Codex dolmen 2',
      ]);
      expect(threads.map((thread) => thread.title)).toEqual(['Codex dolmen 1', 'Codex dolmen 2']);
    }
  );

  test.each([false, true])(
    'compares full stored session names beyond the display limit, explicit: %s',
    async (explicit) => {
      const folder = `/synthetic/${'x'.repeat(73)}`;
      const title = `Codex ${'x'.repeat(73)} 1`;
      const db = new Database(join(namingDir, 'state.sqlite'));
      db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
      CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
      CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'existing',
        title,
        title,
        '',
        folder,
        'desktop',
        0,
        1,
        ''
      );
      db.close();
      const { instance, calls } = adapter(
        { call: async (method) => (method === 'thread/start' ? { thread: { id: 'fresh' } } : {}) },
        [folder],
        { readState: true }
      );
      const result = await instance.start!(
        { ...request, place: { ...place, folder }, ...(explicit ? { sessionTitle: title } : {}) },
        user
      );
      if (explicit) {
        expect(result).toMatchObject({
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining('already in use'),
        });
        expect(calls.some(([method]) => method === 'thread/start')).toBe(false);
      } else {
        expect(result).toMatchObject({ ok: true, value: { title: `Codex ${'x'.repeat(73)} 2` } });
      }
    }
  );

  test.each([false, true])(
    'only resolves folders whose names can collide, explicit: %s',
    async (explicit) => {
      const relevant = '/synthetic/linked-project';
      const { instance, checkoutFolders } = adapter(
        { call: async (method) => (method === 'thread/start' ? { thread: { id: 'fresh' } } : {}) },
        undefined,
        {
          root: place.folder,
          threads: [
            { id: 'one', title: 'Codex dolmen 1', folder: relevant, archived: 0, updatedAt: NOW },
            { id: 'two', title: 'Codex dolmen 2', folder: relevant, archived: 0, updatedAt: NOW },
            {
              id: 'other',
              title: 'Codex other 1',
              folder: '/synthetic/other',
              archived: 0,
              updatedAt: NOW,
            },
          ],
        }
      );
      expect(
        await instance.start!(
          { ...request, inPlace: true, ...(explicit ? { sessionTitle: 'Codex dolmen 3' } : {}) },
          user
        )
      ).toMatchObject({ ok: true, value: { title: 'Codex dolmen 3' } });
      expect(checkoutFolders).toEqual(explicit ? [] : [relevant]);
    }
  );

  test('counts a session in a user linked worktree as part of its main project', async () => {
    const { instance } = adapter(
      { call: async (method) => (method === 'thread/start' ? { thread: { id: 'fresh' } } : {}) },
      undefined,
      {
        root: place.folder,
        threads: [
          {
            id: 'linked',
            title: 'Codex dolmen 1',
            folder: '/user-owned/worktree',
            archived: 0,
            updatedAt: NOW,
          },
        ],
      }
    );
    expect(await instance.start!(request, user)).toMatchObject({
      ok: true,
      value: { title: 'Codex dolmen 2' },
    });
  });

  test.each([false, true])(
    'keeps names occupied after a worktree is deleted, explicit: %s',
    async (explicit) => {
      const { instance, calls } = adapter(
        { call: async (method) => (method === 'thread/start' ? { thread: { id: 'fresh' } } : {}) },
        undefined,
        {
          threads: [
            {
              id: 'missing',
              title: 'Codex dolmen 1',
              folder: '/synthetic/deleted-worktree',
              archived: 0,
              updatedAt: NOW,
            },
          ],
        }
      );
      const result = await instance.start!(
        { ...request, inPlace: true, ...(explicit ? { sessionTitle: 'Codex dolmen 1' } : {}) },
        user
      );
      if (explicit) {
        expect(result).toMatchObject({
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining('already in use'),
        });
        expect(calls.some(([method]) => method === 'thread/start')).toBe(false);
      } else {
        expect(result).toMatchObject({ ok: true, value: { title: 'Codex dolmen 2' } });
      }
    }
  );

  test('an omitted session title uses the next free generic project name, never the task title', async () => {
    const { instance, calls } = adapter(
      {
        call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}),
      },
      undefined,
      {
        roots: { '/other': '/other' },
        threads: [
          { id: 'one', title: 'Codex dolmen 1', folder: place.folder, archived: 0, updatedAt: NOW },
          {
            id: 'three',
            title: 'Codex dolmen 3',
            folder: place.folder,
            archived: 0,
            updatedAt: NOW,
          },
          { id: 'old', title: 'Codex dolmen 2', folder: place.folder, archived: 1, updatedAt: NOW },
          { id: 'foreign', title: 'Codex dolmen 2', folder: '/other', archived: 0, updatedAt: NOW },
        ],
      }
    );
    expect(await instance.start?.(request, user)).toMatchObject({
      ok: true,
      value: { title: 'Codex dolmen 2' },
    });
    expect(calls).toContainEqual(['thread/name/set', { threadId: 'th1', name: 'Codex dolmen 2' }]);
  });

  test('uses the requested session title independently of the task title', async () => {
    const { instance, calls } = adapter({
      call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}),
    });
    const result = await instance.start?.({ ...request, sessionTitle: 'Codex hyperneo 2' }, user);
    expect(result).toMatchObject({ ok: true, value: { title: 'Codex hyperneo 2' } });
    expect(calls).toContainEqual([
      'thread/name/set',
      { threadId: 'th1', name: 'Codex hyperneo 2' },
    ]);
  });

  test('starts a named thread in the folder and sends the first turn', async () => {
    const { instance, calls, closed } = adapter({
      call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}),
    });
    expect(await instance.start?.(request, user)).toEqual({
      ok: true,
      value: {
        ref: { adapter: 'codex-desktop', id: 'th1' },
        title: 'Codex dolmen 1',
        place,
        execution: { directory: place.folder, machine: place.machine },
        status: 'running',
        lastActivityAt: NOW,
        link: 'codex://threads/th1',
        startedTurnId: 'turn-opening',
      },
    });
    expect(calls).toEqual([
      ['thread/start', { ...threadAccess, cwd: '/focus/dolmen' }],
      ['thread/name/set', { threadId: 'th1', name: 'Codex dolmen 1' }],
      [
        'desktop/start-turn',
        {
          ...turnAccess,
          threadId: 'th1',
          input: [{ type: 'text', text: openingMessage, text_elements: [] }],
        },
      ],
    ]);
    expect(closed()).toBe(true);
  });

  test.each([
    ['acceptEdits', 'user', 'workspace-write', 'workspaceWrite'],
    ['auto', 'auto_review', 'workspace-write', 'workspaceWrite'],
    ['default', 'user', 'read-only', 'readOnly'],
  ] as const)(
    'starts a %s thread with Codex approval on-request and reports the applied pair',
    async (permissionMode, reviewer, sandbox, policy) => {
      const { instance, calls } = adapter({
        call: async (method) =>
          method === 'thread/start'
            ? {
                thread: { id: 'th1' },
                approvalPolicy: 'on-request',
                approvalsReviewer: reviewer,
                sandbox: { type: policy },
              }
            : {},
      });
      expect(await instance.start!({ ...request, permissionMode }, user)).toMatchObject({
        ok: true,
        value: {
          permissionMode,
          watchHint: `Codex approval on-request (reviewer ${reviewer}), sandbox ${sandbox}.`,
        },
      });
      expect(calls.find(([method]) => method === 'thread/start')![1]).toMatchObject({
        approvalPolicy: 'on-request',
        approvalsReviewer: reviewer,
        sandbox,
      });
      expect(calls.find(([method]) => method === 'desktop/start-turn')![1]).toMatchObject({
        approvalPolicy: 'on-request',
        approvalsReviewer: reviewer,
        sandboxPolicy: { type: policy, networkAccess: policy === 'workspaceWrite' },
      });
    }
  );

  test('refuses a permission mode Codex did not apply without opening a turn', async () => {
    const { instance, calls } = adapter({
      call: async (method) =>
        method === 'thread/start'
          ? {
              thread: { id: 'th1' },
              approvalPolicy: 'never',
              approvalsReviewer: 'user',
              sandbox: { type: 'dangerFullAccess' },
            }
          : {},
    });
    expect(
      await instance.start!({ ...request, permissionMode: 'acceptEdits' }, user)
    ).toMatchObject({
      ok: false,
      reason: 'unsupported',
      detail: expect.stringContaining(
        'Codex applied approval never and sandbox dangerFullAccess, not on-request and workspace-write'
      ),
    });
    expect(calls.map(([method]) => method)).toEqual(['thread/start']);
  });

  test.each(['ECONNREFUSED', 'ENOENT'])(
    'opens the first turn on the shared app-server when Desktop IPC is absent: %s',
    async (code) => {
      const shared: Array<[string, Record<string, unknown>]> = [];
      const { instance } = adapter(
        {
          call: async (method) => {
            if (method === 'desktop/start-turn')
              throw Object.assign(new Error(`connect ${code} ipc.sock`), { code });
            return method === 'thread/start' ? { thread: { id: 'th1' } } : {};
          },
        },
        ['/focus/dolmen'],
        {
          shared: {
            call: async (method, params) => {
              shared.push([method, params]);
              return method === 'turn/start' ? { turn: { id: 'turn-shared' } } : {};
            },
            close: async () => {},
          },
        }
      );
      expect(await instance.start?.(request, user)).toMatchObject({
        ok: true,
        value: { ref: { adapter: 'codex-desktop', id: 'th1' }, status: 'running' },
      });
      expect(shared).toEqual([
        ['thread/resume', { threadId: 'th1', excludeTurns: true, sandbox: 'danger-full-access' }],
        [
          'turn/start',
          {
            ...turnAccess,
            threadId: 'th1',
            input: [{ type: 'text', text: openingMessage, text_elements: [] }],
          },
        ],
      ]);
    }
  );

  test('creates the thread on the shared app-server, which the app lists, when Desktop IPC is missing', async () => {
    const shared: string[] = [];
    const { instance, calls } = adapter(
      {
        call: async (method) => {
          if (method === 'desktop/start-turn')
            throw Object.assign(new Error('connect ENOENT ipc.sock'), { code: 'ENOENT' });
          return {};
        },
      },
      ['/focus/dolmen'],
      {
        desktopSocketPath: join(namingDir, 'missing-ipc.sock'),
        shared: {
          call: async (method) => {
            shared.push(method);
            return method === 'thread/start'
              ? { thread: { id: 'th1' } }
              : method === 'turn/start'
                ? { turn: { id: 'turn-shared' } }
                : {};
          },
          close: async () => {},
        },
      }
    );
    expect(await instance.start?.(request, user)).toMatchObject({
      ok: true,
      value: {
        ref: { adapter: 'codex-desktop', id: 'th1' },
        status: 'running',
        startedTurnId: 'turn-shared',
      },
    });
    expect(shared).toContain('thread/start');
    expect(calls.map(([method]) => method)).not.toContain('thread/start');
  });

  test.each(['acceptEdits', 'default'] as const)(
    'refuses %s without Codex Desktop, which would answer its approvals',
    async (permissionMode) => {
      const shared: string[] = [];
      const { instance, calls } = adapter({ call: async () => ({}) }, ['/focus/dolmen'], {
        desktopSocketPath: join(namingDir, 'missing-ipc.sock'),
        shared: {
          call: async (method) => {
            shared.push(method);
            return {};
          },
          close: async () => {},
        },
      });
      expect(await instance.start!({ ...request, permissionMode }, user)).toMatchObject({
        ok: false,
        reason: 'unsupported',
        notSent: true,
        detail: expect.stringContaining('Codex Desktop is not running'),
      });
      expect([...shared, ...calls.map(([method]) => method)]).toEqual([]);
    }
  );

  test('does not open an acceptEdits turn on the app-server when Desktop IPC disappears', async () => {
    const shared: string[] = [];
    const { instance } = adapter(
      {
        call: async (method) => {
          if (method === 'desktop/start-turn')
            throw Object.assign(new Error('connect ENOENT ipc.sock'), { code: 'ENOENT' });
          return method === 'thread/start'
            ? {
                thread: { id: 'th1' },
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'workspaceWrite' },
              }
            : {};
        },
      },
      ['/focus/dolmen'],
      {
        shared: {
          call: async (method) => {
            shared.push(method);
            return {};
          },
          close: async () => {},
        },
      }
    );
    expect(
      await instance.start!({ ...request, permissionMode: 'acceptEdits' }, user)
    ).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      detail: expect.stringContaining('Codex Desktop is not running'),
    });
    expect(shared).toEqual([]);
  });

  test('an app-server opening turn without an id is not confirmed', async () => {
    const { instance } = adapter(
      {
        call: async (method) => {
          if (method === 'desktop/start-turn')
            throw Object.assign(new Error('connect ENOENT ipc.sock'), { code: 'ENOENT' });
          return {};
        },
      },
      ['/focus/dolmen'],
      {
        desktopSocketPath: join(namingDir, 'missing-ipc.sock'),
        shared: {
          call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}),
          close: async () => {},
        },
      }
    );
    const started = await instance.start?.(request, user);
    expect(started).toMatchObject({ ok: false, reason: 'not_delivered' });
    expect(started?.ok ? '' : started?.detail).toContain(
      'Thread th1 was created, but its opening turn was not confirmed.'
    );
  });

  test('keeps creating through the bootstrap server while Desktop IPC listens', async () => {
    const socketPath = join(namingDir, 'ipc.sock');
    const listener = createServer().listen(socketPath);
    await once(listener, 'listening');
    try {
      const { instance, calls } = adapter(
        { call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}) },
        ['/focus/dolmen'],
        { desktopSocketPath: socketPath }
      );
      expect(await instance.start?.(request, user)).toMatchObject({ ok: true });
      expect(calls.map(([method]) => method)).toContain('thread/start');
    } finally {
      listener.close();
    }
  });

  test('the opening text includes the spans Desktop needs to render its live turn', async () => {
    const { instance, calls } = adapter({
      call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}),
    });
    expect(await instance.start?.(request, user)).toMatchObject({ ok: true });
    const opening = calls.find(([method]) => method === 'desktop/start-turn')?.[1];
    expect(opening?.input).toEqual([{ type: 'text', text: openingMessage, text_elements: [] }]);
  });

  test('creates the repo project and assigns the new worktree thread to it', async () => {
    const { instance, calls, projectFolders } = adapter(
      { call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}) },
      ['/focus/dolmen/web'],
      { root: '/focus/dolmen' }
    );
    expect(
      await instance.start?.({ ...request, place: { ...place, folder: '/focus/dolmen/web' } }, user)
    ).toMatchObject({ ok: true });
    expect(projectFolders).toEqual(['/focus/dolmen']);
    expect(calls.find(([method]) => method === 'thread/start')?.[1]).toMatchObject({
      cwd: '/codex/worktrees/abcd1234/dolmen',
      projectId: 'project-1',
      developerInstructions: expect.stringContaining('HYPERNEO_WORKTREES'),
      config: {
        shell_environment_policy: {
          set: {
            HYPERNEO_WORKTREES: expect.stringMatching(/worktrees$/),
            HYPERNEO_BUILDS: expect.stringContaining('/work/builds/'),
            CARGO_BUILD_BUILD_DIR: expect.stringMatching(/\/work\/builds\/.*\/cargo-build$/),
          },
        },
      },
    });
  });

  test('starts a thread in a git repo in its own detached worktree', async () => {
    const { instance, calls, spawned } = adapter(
      { call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}) },
      ['/focus/dolmen'],
      { root: '/focus/dolmen' }
    );
    expect(await instance.start?.(request, user)).toMatchObject({
      ok: true,
      value: {
        place,
        execution: { directory: '/codex/worktrees/abcd1234/dolmen', machine: place.machine },
        checkout: '/codex/worktrees/abcd1234/dolmen',
      },
    });
    expect(spawned).toEqual([
      {
        args: ['git', 'worktree', 'add', '--detach', '/codex/worktrees/abcd1234/dolmen', 'HEAD'],
        cwd: '/focus/dolmen',
      },
    ]);
    expect(calls[0]).toEqual([
      'thread/start',
      { ...threadAccess, cwd: '/codex/worktrees/abcd1234/dolmen' },
    ]);
  });

  test('keeps a shared non-coding home in place despite its Git parent', async () => {
    const { instance, calls, spawned, projectFolders } = adapter(
      { call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}) },
      ['/focus/dolmen'],
      { root: '/focus', linked: false }
    );
    const result = await instance.start?.({ ...request, inPlace: true }, user);
    expect(result).toMatchObject({ ok: true, value: { place } });
    expect(result).not.toHaveProperty('value.checkout');
    expect(spawned).toEqual([]);
    expect(calls[0]).toEqual(['thread/start', { ...threadAccess, cwd: '/focus/dolmen' }]);
    expect(projectFolders).toEqual(['/focus/dolmen']);
  });

  test('runs in place when the folder is already a linked worktree', async () => {
    const { instance, calls, spawned, projectFolders } = adapter(
      { call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}) },
      ['/focus/dolmen'],
      { root: '/focus/dolmen-main', linked: true }
    );
    expect(await instance.start?.(request, user)).toMatchObject({ ok: true, value: { place } });
    expect(spawned).toEqual([]);
    expect(calls[0]).toEqual(['thread/start', { ...threadAccess, cwd: '/focus/dolmen' }]);
    expect(projectFolders).toEqual(['/focus/dolmen-main']);
  });

  test('runs a subfolder start at the worktree root', async () => {
    const { instance, calls } = adapter(
      { call: async (method) => (method === 'thread/start' ? { thread: { id: 'th1' } } : {}) },
      ['/focus/dolmen/web'],
      { root: '/focus/dolmen' }
    );
    await instance.start?.(
      { ...request, place: { ...place, folder: '/focus/dolmen/web', name: 'web' } },
      user
    );
    expect(calls[0]).toEqual([
      'thread/start',
      { ...threadAccess, cwd: '/codex/worktrees/abcd1234/dolmen' },
    ]);
  });

  test('keeps the worktree when thread creation is unconfirmed', async () => {
    const { instance, spawned } = adapter({ call: async () => ({}) }, ['/focus/dolmen'], {
      root: '/focus/dolmen',
    });
    expect(await instance.start?.(request, user)).toMatchObject({ ok: false });
    expect(spawned.map(({ args }) => args.slice(0, 3))).toEqual([['git', 'worktree', 'add']]);
  });

  test('does not start a thread when the worktree cannot be created', async () => {
    const { instance, calls, closed } = adapter({}, ['/focus/dolmen'], {
      root: '/focus/dolmen',
      exit: 128,
    });
    expect(await instance.start?.(request, user)).toEqual({
      ok: false,
      reason: 'not_delivered',
      detail: 'Could not create a worktree in /focus/dolmen: fatal: already exists',
    });
    expect(calls).toEqual([]);
    expect(closed()).toBe(true);
  });

  test('needs an existing folder on this machine', async () => {
    const { instance, calls } = adapter({});
    const start = (at: Record<string, string>) =>
      instance.start?.({ ...request, place: at as typeof place }, user);
    expect(await start({ machine: 'laptop', name: 'Chats' })).toMatchObject({
      reason: 'invalid_place',
    });
    expect(await start({ ...place, machine: 'imac' })).toMatchObject({ reason: 'invalid_place' });
    expect(await start({ ...place, folder: '/gone' })).toEqual({
      ok: false,
      reason: 'invalid_place',
      detail: '/gone does not exist. To start a new project there, pass createFolder: true.',
    });
    expect(calls).toEqual([]);
  });

  test('reports an absent app-server and a thread left without its first turn', async () => {
    expect(await adapter(new Error('ENOENT')).instance.start?.(request, user)).toEqual({
      ok: false,
      reason: 'unreachable',
      detail: 'The Codex app-server is not running: ENOENT',
    });
    const halfway = adapter({
      call: async (method) => {
        if (method === 'desktop/start-turn') throw new Error('desktop/start-turn: busy');
        return method === 'thread/start' ? { threadId: 'th2' } : {};
      },
    });
    expect(await halfway.instance.start?.(request, user)).toEqual({
      ok: false,
      reason: 'not_delivered',
      detail:
        'desktop/start-turn: busy Thread th2 was created, but its opening turn was not confirmed.',
    });
    expect(halfway.closed()).toBe(true);
  });
});

describe('Codex reuse configuration resolution', () => {
  test('uses the start catalog without creating a thread or turn', async () => {
    const run = adapter({ call: async () => catalog });
    expect(
      await run.instance.resolveStartConfiguration!({
        ...request,
        model: 'sol 6.1',
        effort: ' Medium ',
      })
    ).toEqual({ ok: true, value: { model: 'gpt-6.1-sol', effort: 'medium' } });
    expect(run.calls.map(([method]) => method)).toEqual(['model/list']);
    expect(run.closed()).toBe(true);
    expect(run.spawned).toEqual([]);
  });
});
