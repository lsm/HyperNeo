import {
  REMOTE_CONTROL_STATES,
  isClaudeRemoteControlUrl,
  type RemoteControlState,
} from '@hyperneo/shared/types/remote-control';
import { hasNativeSessionLinkOpener, openNativeSessionLink } from '../lib/runtime-capabilities.ts';

export function opensInClaudeDesktop(): boolean {
  const host = window.location.hostname;
  return (
    hasNativeSessionLinkOpener() ||
    ['localhost', '127.0.0.1', '[::1]'].includes(host) ||
    host.endsWith('.localhost')
  );
}

export function openInClaudeDesktop(sessionId: string): Promise<unknown> | undefined {
  const link = `claude://claude.ai/epitaxy/${encodeURIComponent(sessionId)}`;
  if (hasNativeSessionLinkOpener()) return openNativeSessionLink(link);
  window.location.assign(link);
  return undefined;
}

type FollowedSession =
  | { adapter: string; link: string | null; remoteControl?: RemoteControlState | boolean }
  | { ok: false; detail?: string };

export async function openCheckedClaudeSession(follow: () => Promise<FollowedSession>): Promise<{
  state: RemoteControlState | 'unavailable';
  opened: boolean;
  popupBlocked?: true;
  detail?: string;
}> {
  const native = hasNativeSessionLinkOpener();
  let state: RemoteControlState | 'unavailable' = 'unavailable';
  let tab: Window | null = null;
  let opened = false;
  try {
    if (!native) {
      tab = window.open('about:blank', '_blank');
      if (tab) tab.opener = null;
    }
    const result = await follow();
    if ('ok' in result && result.detail) return { state, opened, detail: result.detail };
    if ('adapter' in result && result.adapter === 'claude-desktop')
      state =
        REMOTE_CONTROL_STATES.find((candidate) => candidate === result.remoteControl) ??
        'unavailable';
    if (state !== 'on' || !('link' in result) || !isClaudeRemoteControlUrl(result.link))
      return { state, opened };
    if (native) {
      const handoff = openNativeSessionLink(result.link);
      if (!handoff) return { state, opened };
      await handoff;
    } else {
      if (!tab) return { state, opened, popupBlocked: true };
      if (tab.closed) return { state, opened };
      tab.location.replace(result.link);
    }
    opened = true;
    return { state, opened };
  } catch {
    return { state, opened };
  } finally {
    if (!opened) tab?.close();
  }
}
