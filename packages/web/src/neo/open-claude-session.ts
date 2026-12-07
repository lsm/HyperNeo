import {
  REMOTE_CONTROL_STATES,
  type RemoteControlState,
} from '@hyperneo/shared/types/remote-control';
import { hasNativeSessionLinkOpener, openNativeSessionLink } from '../lib/runtime-capabilities.ts';

type FollowedSession =
  | { adapter: string; link: string | null; remoteControl?: RemoteControlState }
  | { ok: false };

const claudeBridge = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+$/;

export async function openCheckedClaudeSession(
  follow: () => Promise<FollowedSession>
): Promise<{ state: RemoteControlState | 'unavailable'; opened: boolean; popupBlocked?: true }> {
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
    if ('adapter' in result && result.adapter === 'claude-desktop')
      state =
        REMOTE_CONTROL_STATES.find((candidate) => candidate === result.remoteControl) ??
        'unavailable';
    if (state !== 'on' || !('link' in result) || !result.link || !claudeBridge.test(result.link))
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
