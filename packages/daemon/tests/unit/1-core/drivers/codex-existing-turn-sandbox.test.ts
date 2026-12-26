import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  queueCodexMessage,
  recordedCodexAccess,
  type CodexDesktopAdapterDeps,
} from '../../../../src/lib/drivers/codex-desktop-adapter';
import { configureWorkerSandbox } from '../../../../src/lib/drivers/worker-sandbox';

describe('existing Codex queued turn sandbox preference', () => {
  let root = '';
  afterEach(() => {
    configureWorkerSandbox(() => 'off');
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  function fixture(marked: boolean, loaded: boolean, refuseSettings = false) {
    root = mkdtempSync(join(tmpdir(), 'codex-old-policy-'));
    mkdirSync(join(root, '.git'));
    if (marked) writeFileSync(join(root, '.git/hyperneo-worker-sandbox'), 'restricted');
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    let cliCalls = 0;
    const deps = {
      desktopRunning: async () => false,
      newId: () => 'next-input',
      spawn: () => {
        cliCalls++;
        throw new Error('CLI fallback cannot refresh the policy');
      },
      appServer: async () => ({
        call: async (method: string, params: Record<string, unknown>) => {
          calls.push({ method, params });
          if (method === 'thread/loaded/list')
            return { data: loaded ? ['old-thread'] : [], nextCursor: null };
          if (method === 'permissionProfile/list')
            return { data: [{ id: 'hyperneo-worker', allowed: true }] };
          if (method === 'thread/settings/update' && refuseSettings)
            throw new Error('policy refresh refused');
          if (method === 'thread/turns/list')
            return { data: [{ id: 'turn-1', status: 'inProgress' }] };
          if (method === 'thread/queue/add') return { queuedSubmission: { id: 'queued-next' } };
          return {};
        },
        close: () => {},
      }),
    } as unknown as CodexDesktopAdapterDeps;
    const detail = {
      thread: {
        id: 'old-thread',
        folder: root,
        title: 'Old restricted worker',
        archived: 0,
        updatedAt: 1,
        rolloutPath: join(root, 'rollout.jsonl'),
        approvalMode: 'never',
      },
      roots: [],
    };
    return { calls, deps, detail, cliCalls: () => cliCalls };
  }

  for (const marked of [false, true])
    for (const loaded of [false, true])
      test(`off replaces old policy before enqueue (marked=${marked}, loaded=${loaded})`, async () => {
        configureWorkerSandbox(() => 'off');
        const f = fixture(marked, loaded);
        expect(await queueCodexMessage(f.detail, 'continue', f.deps)).toMatchObject({
          ok: true,
          value: { queuedSubmissionId: 'queued-next' },
        });
        expect(f.calls.map((call) => call.method)).toEqual([
          'thread/loaded/list',
          ...(!loaded ? ['thread/resume'] : []),
          'thread/settings/update',
          'thread/turns/list',
          'thread/queue/add',
        ]);
        if (!loaded)
          expect(f.calls.find((call) => call.method === 'thread/resume')?.params).toEqual({
            threadId: 'old-thread',
            excludeTurns: true,
            sandbox: 'danger-full-access',
          });
        expect(f.calls.find((call) => call.method === 'thread/settings/update')?.params).toEqual({
          threadId: 'old-thread',
          sandboxPolicy: { type: 'dangerFullAccess' },
        });
        expect(f.cliCalls()).toBe(0);
      });

  test.each(['on-request', null])(
    'off keeps the sandbox of a thread not recorded as approvals off: %s',
    async (approvalMode) => {
      configureWorkerSandbox(() => 'off');
      const f = fixture(false, false);
      const detail = { ...f.detail, thread: { ...f.detail.thread, approvalMode } };
      expect(await queueCodexMessage(detail, 'continue', f.deps)).toMatchObject({
        ok: true,
        value: { queuedSubmissionId: 'queued-next' },
      });
      expect(f.calls.map((call) => call.method)).toEqual([
        'thread/loaded/list',
        'thread/resume',
        'thread/turns/list',
        'thread/queue/add',
      ]);
      expect(f.calls.find((call) => call.method === 'thread/resume')?.params).toEqual({
        threadId: 'old-thread',
        excludeTurns: true,
      });
    }
  );

  test.each(['off', 'always'] as const)(
    '%s re-sends the approval and sandbox an unprepared thread last applied',
    async (preference) => {
      configureWorkerSandbox(() => preference);
      const f = fixture(false, false);
      const settings = (approvalsReviewer: string, write: string[]) =>
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'thread_settings_applied',
            thread_settings: {
              approval_policy: 'on-request',
              approvals_reviewer: approvalsReviewer,
              permission_profile: {
                type: 'managed',
                network: 'restricted',
                file_system: {
                  entries: [
                    { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
                    ...write.map((path) => ({ path: { type: 'path', path }, access: 'write' })),
                  ],
                },
              },
            },
          },
        });
      writeFileSync(
        f.detail.thread.rolloutPath,
        `${settings('user', [root])}\n${settings('auto_review', [root, '/builds'])}\n`
      );
      const detail = { ...f.detail, thread: { ...f.detail.thread, approvalMode: 'on-request' } };
      expect(await queueCodexMessage(detail, 'continue', f.deps)).toMatchObject({ ok: true });
      expect(f.calls.find((call) => call.method === 'thread/resume')?.params).toEqual({
        threadId: 'old-thread',
        excludeTurns: true,
        sandbox: 'workspace-write',
      });
      expect(f.calls.find((call) => call.method === 'thread/settings/update')?.params).toEqual({
        threadId: 'old-thread',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [root, '/builds'],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      });
    }
  );

  test.each(['off', 'always'] as const)(
    '%s refuses a server follow-up to a thread whose approvals go to the user',
    async (preference) => {
      configureWorkerSandbox(() => preference);
      const f = fixture(false, false);
      writeFileSync(
        f.detail.thread.rolloutPath,
        `${JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'thread_settings_applied',
            thread_settings: {
              approval_policy: 'on-request',
              approvals_reviewer: 'user',
              permission_profile: { type: 'managed', file_system: { entries: [] } },
            },
          },
        })}\n`
      );
      expect(await queueCodexMessage(f.detail, 'continue', f.deps)).toMatchObject({
        ok: false,
        reason: 'unsupported',
      });
      expect(f.calls).toEqual([]);
      expect(f.cliCalls()).toBe(0);
    }
  );

  test.each([false, true])(
    'off keeps the read-only profile of a never-approval thread (record behind 4MB: %s)',
    async (buried) => {
      configureWorkerSandbox(() => 'off');
      const f = fixture(false, false);
      const record = JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: {
            approval_policy: 'never',
            permission_profile: {
              type: 'managed',
              network: 'restricted',
              file_system: { entries: [] },
            },
          },
        },
      });
      const filler = buried
        ? `${JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(1024) } })}\n`.repeat(
            5 * 1024
          )
        : '';
      writeFileSync(f.detail.thread.rolloutPath, `${record}\n${filler}`);
      const detail = { ...f.detail, thread: { ...f.detail.thread, approvalMode: 'never' } };
      expect(await queueCodexMessage(detail, 'continue', f.deps)).toMatchObject({ ok: true });
      expect(f.calls.find((call) => call.method === 'thread/resume')?.params).toEqual({
        threadId: 'old-thread',
        excludeTurns: true,
        sandbox: 'read-only',
      });
      expect(f.calls.find((call) => call.method === 'thread/settings/update')?.params).toEqual({
        threadId: 'old-thread',
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      });
    }
  );

  test('a profile that writes only through special roots stays workspace-write', () => {
    const record = JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'thread_settings_applied',
        thread_settings: {
          approval_policy: 'on-request',
          permission_profile: {
            type: 'managed',
            network: 'enabled',
            file_system: {
              entries: [
                { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
                { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
              ],
            },
          },
        },
      },
    });
    expect(recordedCodexAccess([record])).toEqual({
      sandbox: 'workspace-write',
      turn: {
        approvalPolicy: 'on-request',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: true,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      },
    });
  });

  test('off does not enqueue when the policy refresh is rejected', async () => {
    configureWorkerSandbox(() => 'off');
    const f = fixture(false, true, true);
    expect(await queueCodexMessage(f.detail, 'continue', f.deps)).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      notSent: true,
      detail: expect.stringContaining('thread/settings/update'),
    });
    expect(f.calls.some((call) => call.method === 'thread/queue/add')).toBe(false);
    expect(f.cliCalls()).toBe(0);
  });

  test('off does not bypass a required policy refresh through the offline CLI', async () => {
    configureWorkerSandbox(() => 'off');
    const f = fixture(false, true);
    f.deps.appServer = async () => {
      throw new Error('synthetic app-server unavailable');
    };
    expect(await queueCodexMessage(f.detail, 'continue', f.deps)).toMatchObject({ ok: false });
    expect(f.cliCalls()).toBe(0);
  });
});
