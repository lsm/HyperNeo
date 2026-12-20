import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  openCheckedClaudeSession,
  openInClaudeDesktop,
  opensInClaudeDesktop,
} from '../open-claude-session.ts';

const bridge = 'https://claude.ai/code/session_FreshBridge';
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

describe('openCheckedClaudeSession', () => {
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
    expect(invoke).toHaveBeenCalledExactlyOnceWith('plugin:session-links|open', { url: bridge });
  });
});

describe('openInClaudeDesktop', () => {
  test('hands the session to the desktop app opener when there is one', async () => {
    const invoke = vi.fn(async () => undefined);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    await openInClaudeDesktop('local_abc');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('plugin:session-links|open', {
      url: 'claude://claude.ai/epitaxy/local_abc',
    });
  });

  test('opens the Claude app link from the browser', () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    expect(openInClaudeDesktop('local_abc')).toBeUndefined();
    expect(assign).toHaveBeenCalledExactlyOnceWith('claude://claude.ai/epitaxy/local_abc');
  });
});

describe('opensInClaudeDesktop', () => {
  test.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['[::1]', true],
    ['hyperneo.localhost', true],
    ['laptop.example.test', false],
    ['192.168.1.20', false],
  ])('a browser on %s → %s', (hostname, expected) => {
    vi.stubGlobal('location', { ...window.location, hostname });
    expect(opensInClaudeDesktop()).toBe(expected);
  });

  test('is true inside the desktop app whatever the host', () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'laptop.example.test' });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    expect(opensInClaudeDesktop()).toBe(true);
  });
});
