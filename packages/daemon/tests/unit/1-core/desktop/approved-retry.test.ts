import type { NeoQuestionAction } from '@hyperneo/shared/types/neo-ask';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

type Reply = {
  decision: 'allowed' | 'refused';
  reason: string | null;
  dispatched: boolean;
  structuredContent?: unknown;
};
const host = vi.hoisted(() => ({
  inputs: [] as string[],
  replies: [] as Reply[],
  window: {} as unknown,
  onWait: () => {},
}));
vi.mock('../../../../src/lib/desktop/call-audit.ts', () => ({
  dispatchAuditedDesktopCall: async (_dir: string, request: { tool: string }) => {
    if (request.tool === 'get_window_state')
      return {
        decision: 'allowed',
        reason: null,
        dispatched: true,
        bundle_id: app,
        structuredContent: host.window,
      };
    host.inputs.push(request.tool);
    const reply = host.replies.shift() ?? done;
    return { bundle_id: app, ...reply };
  },
}));
vi.mock('../../../../src/lib/desktop/app-build.ts', () => ({
  readDesktopAppBuild: async () => ({ version: '1', commit: null, features: [] }),
}));
vi.mock('node:timers/promises', () => ({ setTimeout: async () => host.onWait() }));

const { approvalSnapshot } = await import('../../../../src/lib/desktop/approval-snapshot.ts');
const { prepareWorkerAction } = await import('../../../../src/lib/desktop/worker-action.ts');
const { decideApprovedRetry } = await import('../../../../src/lib/desktop/approved-retry.ts');

const app = 'com.google.Chrome';
const done: Reply = {
  decision: 'allowed',
  reason: null,
  dispatched: true,
  structuredContent: { effect: 'confirmed' },
};
const page = {
  pid: 42,
  window_id: 7,
  window_title: 'Account',
  window_bounds: { x: 0, y: 0 },
  screenshot_scale: 2,
  ui_tree_revision: 6,
  located: 3,
  elements: [
    {
      role: 'AXTextField',
      title: 'Email',
      value: 'ada@example.com',
      depth: 2,
      walk_order: 1,
      element_token: 's6:1',
      web_origin: 'https://shop.example',
      frame: { x: 10, y: 10, w: 80, h: 20 },
    },
    {
      role: 'AXButton',
      label: 'Close account',
      depth: 2,
      walk_order: 3,
      element_token: 's6:3',
      web_origin: 'https://shop.example',
      frame: { x: 10, y: 50, w: 80, h: 20 },
    },
  ],
  observations: [],
};
const calls = {
  click: {
    tool: 'click',
    args: { pid: 42, window_id: 7, element_token: 's6:3', ui_tree_revision: 6 },
  },
  press_key: {
    tool: 'press_key',
    args: { pid: 42, window_id: 7, element_token: 's6:1', key: 'Return', ui_tree_revision: 6 },
  },
};
const scope = {
  todo: {
    id: 'todo',
    worker: 'worker',
    title: 'Close',
    named: null,
    apps: JSON.stringify([{ bundleId: app }]),
    askApps: JSON.stringify([{ bundleId: app, seen: 'all' }]),
    active: 1,
  },
  workDir: '/work',
  liveTodos: ['todo'],
  dataDir: '/data',
  humanPays: false,
  recordAudit: async () => {},
};
const refused = (reason: string): Reply => ({ decision: 'refused', reason, dispatched: false });
const notInFront: Reply = {
  decision: 'allowed',
  reason: 'driver_error',
  dispatched: false,
  structuredContent: {
    effect: 'refused',
    escalation: { target: 'foreground', reason: 'press_would_raise_window' },
  },
};

async function approve(tool: keyof typeof calls, expiresAt = Date.now() + 600000) {
  const call = calls[tool];
  const snapshot = approvalSnapshot(page, call)?.value?.snapshot;
  const action = { kind: 'account', app, summary: 'Close', call, snapshot } as NeoQuestionAction;
  const prepared = await prepareWorkerAction(action, 'card', expiresAt, async () => scope);
  if (!prepared.perform) return prepared.refused;
  return prepared.perform();
}

beforeEach(() => {
  host.inputs = [];
  host.replies = [];
  host.window = page;
  host.onWait = () => {};
});

describe('prepareWorkerAction', () => {
  test('a disabled retry leaves the first unsent refusal intact', async () => {
    const before = scope.dataDir;
    const dir = await mkdtemp(join(tmpdir(), 'approved-retry-'));
    try {
      scope.dataDir = dir;
      await mkdir(join(dir, 'desktop'));
      await writeFile(join(dir, 'desktop', 'approved-retry.off'), '');
      host.replies = [refused('window_busy')];
      expect(await approve('click')).toMatchObject(refused('window_busy'));
      expect(host.inputs).toEqual(['click']);
    } finally {
      scope.dataDir = before;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ['click', 'desktop_queued'],
    ['press_key', 'window_busy'],
  ] as const)('sends the %s again while %s refuses it unsent', async (tool, reason) => {
    host.replies = [refused(reason), refused(reason)];
    expect(await approve(tool)).toMatchObject({ decision: 'allowed', dispatched: true });
    expect(host.inputs).toEqual([tool, tool, tool]);
  });

  test.each(['click', 'press_key'] as const)(
    'sends the %s once more after a stale revision, not twice',
    async (tool) => {
      host.replies = [refused('stale_revision')];
      expect(await approve(tool)).toMatchObject({ dispatched: true });
      host.inputs = [];
      host.replies = [refused('stale_revision'), refused('stale_revision')];
      expect(await approve(tool)).toMatchObject({ reason: 'stale_revision' });
      expect(host.inputs).toEqual([tool, tool]);
    }
  );

  test('sends again when the window was not in front and nothing was sent', async () => {
    host.replies = [notInFront];
    expect(await approve('press_key')).toMatchObject({
      structuredContent: { effect: 'confirmed' },
    });
    expect(host.inputs).toEqual(['press_key', 'press_key']);
  });

  test.each([
    ['an input that may have happened', { ...refused('stale_revision'), dispatched: true }],
    ['a refusal that is not passing', refused('target_mismatch')],
    ['a bare refused effect after sending', { ...notInFront, dispatched: true }],
  ])('does not send again after %s', async (_name, reply) => {
    host.replies = [reply];
    expect(await approve('click')).toMatchObject(reply);
    expect(host.inputs).toEqual(['click']);
  });

  test('ends as expired when the card runs out while the desktop is busy', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      host.replies = [refused('desktop_busy')];
      const expiresAt = Date.now() + 500;
      host.onWait = () => vi.setSystemTime(expiresAt);
      expect(await approve('click', expiresAt)).toMatchObject({ reason: 'approval_expired' });
      expect(host.inputs).toEqual(['click']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('decideApprovedRetry', () => {
  const now = 1000;
  const later = now + 600000;

  test('retries one stale revision at once and waits for a busy desktop or a hidden window', () => {
    expect(decideApprovedRetry('click', refused('stale_revision'), false, later, now)).toBe(0);
    expect(decideApprovedRetry('click', refused('stale_revision'), true, later, now)).toBe(
      'stale_again'
    );
    expect(decideApprovedRetry('click', refused('desktop_busy'), true, later, now)).toBe(1000);
    expect(decideApprovedRetry('press_key', notInFront, false, later, now)).toBe(1000);
  });

  test.each([
    ['type_text', refused('desktop_busy'), later, 'tool_not_retried'],
    ['click', { ...refused('desktop_busy'), dispatched: true }, later, 'input_may_have_happened'],
    ['click', refused('target_not_visible'), later, 'not_passing'],
    ['click', refused('desktop_busy'), now, 'approval_expired'],
  ] as const)('refuses %s with %o', (tool, attempt, expiresAt, reason) => {
    expect(decideApprovedRetry(tool, attempt, false, expiresAt, now)).toBe(reason);
  });
});
