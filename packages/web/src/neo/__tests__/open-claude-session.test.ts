import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  openCheckedClaudeSession,
  openInClaudeDesktop,
  opensInClaudeDesktop,
} from '../open-claude-session.ts';

const bridge = 'https://claude.ai/code/session_FreshBridge';
const appBridge = 'claude://claude.ai/code/session_FreshBridge';
const source = { adapter: 'claude-desktop', link: bridge, remoteControl: 'on' } as const;

function reserveTab() {
  const tab = { opener: window, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  return { tab, open };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('openCheckedClaudeSession on a phone', () => {
  beforeEach(() => pointer(true));

  test('reserves a blank tab and clears its opener before following', async () => {
    const { tab, open } = reserveTab();
    const follow = vi.fn(async () => {
      expect(open).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledWith('about:blank', '_blank');
      expect(tab.opener).toBeNull();
      expect(tab.location.replace).not.toHaveBeenCalled();
      return source;
    });
    expect(await openCheckedClaudeSession(follow)).toEqual({ state: 'on', opened: true });
    expect(follow).toHaveBeenCalledOnce();
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(bridge);
    expect(tab.close).not.toHaveBeenCalled();
  });

  test.each([
    [{ ...source, remoteControl: 'connecting' }, 'connecting'],
    [{ ...source, remoteControl: 'refused' }, 'refused'],
    [{ ...source, link: 'https://example.test/code/session_NotClaude' }, 'on'],
    [{ ...source, link: null }, 'on'],
    [{ ...source, adapter: 'codex-desktop' }, 'unavailable'],
    [{ ok: false }, 'unavailable'],
    [{ ok: false, detail: 'Claude Desktop is waiting for archive approval.' }, 'unavailable'],
  ] as const)('closes the unused tab for %j', async (followed, state) => {
    const { tab } = reserveTab();
    expect(await openCheckedClaudeSession(async () => followed)).toEqual({
      state,
      opened: false,
      ...('detail' in followed && { detail: followed.detail }),
    });
    expect(tab.location.replace).not.toHaveBeenCalled();
    expect(tab.close).toHaveBeenCalledOnce();
  });

  test('keeps the confirmed state when the popup is blocked', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    expect(await openCheckedClaudeSession(async () => source)).toEqual({
      state: 'on',
      opened: false,
      popupBlocked: true,
    });
  });

  test('keeps the confirmed state when the user closes the reserved tab', async () => {
    const { tab } = reserveTab();
    expect(
      await openCheckedClaudeSession(async () => {
        tab.closed = true;
        return source;
      })
    ).toEqual({ state: 'on', opened: false });
    expect(tab.location.replace).not.toHaveBeenCalled();
  });

  test('closes the blank tab on a follow error', async () => {
    const { tab } = reserveTab();
    expect(
      await openCheckedClaudeSession(async () => {
        throw new Error('connection closed');
      })
    ).toEqual({ state: 'unavailable', opened: false });
    expect(tab.close).toHaveBeenCalledOnce();
  });
});

describe('openCheckedClaudeSession on a desktop', () => {
  beforeEach(() => pointer(false));

  test('hands the Remote Control session to Claude Desktop without a tab', async () => {
    const { open } = reserveTab();
    const assign = vi.fn(() => window.dispatchEvent(new Event('blur')));
    vi.stubGlobal('location', { ...window.location, assign });
    expect(await openCheckedClaudeSession(async () => source)).toEqual({
      state: 'on',
      opened: true,
    });
    expect(assign).toHaveBeenCalledExactlyOnceWith(appBridge);
    expect(open).not.toHaveBeenCalled();
  });

  test('reports a browser that did not hand over to Claude Desktop', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('location', { ...window.location, assign: vi.fn() });
      const result = openCheckedClaudeSession(async () => source);
      await vi.advanceTimersByTimeAsync(1500);
      expect(await result).toEqual({ state: 'on', opened: false, appMissed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  test('opens claude.ai in a tab when asked for the website', async () => {
    const { tab } = reserveTab();
    expect(await openCheckedClaudeSession(async () => source, true)).toEqual({
      state: 'on',
      opened: true,
    });
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(bridge);
  });

  test('the desktop app falls back to claude.ai when Claude Desktop is missing', async () => {
    const invoke = vi.fn(async (_command: string, { url }: { url: string }) => {
      if (url === appBridge) return Promise.reject('claude_app_missing');
    });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    expect(await openCheckedClaudeSession(async () => source)).toEqual({
      state: 'on',
      opened: true,
    });
    expect(invoke.mock.calls.map(([, input]) => input.url)).toEqual([appBridge, bridge]);
  });

  test('native handoff waits for the check without reserving a tab', async () => {
    const { open } = reserveTab();
    const invoke = vi.fn(async () => {});
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    expect(
      await openCheckedClaudeSession(async () => {
        expect(invoke).not.toHaveBeenCalled();
        return source;
      })
    ).toEqual({ state: 'on', opened: true });
    expect(open).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('plugin:session-links|open', {
      url: appBridge,
    });
  });
});

function pointer(coarse: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({ matches: query === '(pointer: coarse)' && coarse }))
  );
}

describe('openInClaudeDesktop', () => {
  test('hands the session to the desktop app opener when there is one', async () => {
    const invoke = vi.fn(async () => undefined);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    expect(await openInClaudeDesktop('local_abc')).toBe('opened');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('plugin:session-links|open', {
      url: 'claude://claude.ai/epitaxy/local_abc',
    });
  });

  test('reports a failed handoff when the desktop app opener fails', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {
      invoke: vi.fn(async () => {
        throw new Error('Could not open the session app');
      }),
    });
    expect(await openInClaudeDesktop('local_abc')).toBe('failed');
  });

  test('reports the Claude app took the link when the page loses focus', async () => {
    const assign = vi.fn(() => window.dispatchEvent(new Event('blur')));
    vi.stubGlobal('location', { ...window.location, assign });
    expect(await openInClaudeDesktop('local_abc')).toBe('opened');
    expect(assign).toHaveBeenCalledExactlyOnceWith('claude://claude.ai/epitaxy/local_abc');
  });

  test('reports no Claude app when the page keeps focus', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('location', { ...window.location, assign: vi.fn() });
      const opened = openInClaudeDesktop('local_abc');
      await vi.advanceTimersByTimeAsync(1500);
      expect(await opened).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('opensInClaudeDesktop', () => {
  test.each([
    [false, true],
    [true, false],
  ])('a browser with a coarse pointer %s → %s', (coarse, expected) => {
    pointer(coarse);
    expect(opensInClaudeDesktop()).toBe(expected);
  });

  test('is true inside the desktop app on a touch screen', () => {
    pointer(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    expect(opensInClaudeDesktop()).toBe(true);
  });
});
