import { afterEach, describe, expect, test, vi } from 'vitest';
import { openCheckedClaudeSession } from '../open-claude-session.ts';

const bridge = 'https://claude.ai/code/session_FreshBridge';
const source = { adapter: 'claude-desktop', link: bridge, remoteControl: 'on' } as const;

function reserveTab() {
  const tab = { opener: window, location: { replace: vi.fn() }, close: vi.fn() };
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
    expect(await openCheckedClaudeSession(follow)).toBe('on');
    expect(follow).toHaveBeenCalledOnce();
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(bridge);
    expect(tab.close).not.toHaveBeenCalled();
  });

  test.each([
    [{ ...source, remoteControl: 'connecting' }, 'connecting'],
    [{ ...source, remoteControl: 'refused' }, 'refused'],
    [{ ...source, link: 'https://example.test/code/session_NotClaude' }, 'unavailable'],
    [{ ...source, adapter: 'codex-desktop' }, 'unavailable'],
    [{ ok: false }, 'unavailable'],
  ] as const)('closes the unused tab for %j', async (followed, state) => {
    const { tab } = reserveTab();
    expect(await openCheckedClaudeSession(async () => followed)).toBe(state);
    expect(tab.location.replace).not.toHaveBeenCalled();
    expect(tab.close).toHaveBeenCalledOnce();
  });

  test('closes the blank tab on a follow error', async () => {
    const { tab } = reserveTab();
    expect(
      await openCheckedClaudeSession(async () => {
        throw new Error('connection closed');
      })
    ).toBe('unavailable');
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
    ).toBe('on');
    expect(open).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('plugin:session-links|open', { url: bridge });
  });
});
