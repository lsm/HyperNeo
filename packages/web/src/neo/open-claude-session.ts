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
): Promise<RemoteControlState | 'unavailable'> {
  const native = hasNativeSessionLinkOpener();
  let tab: Window | null = null;
  let opened = false;
  try {
    if (!native) {
      tab = window.open('about:blank', '_blank');
      if (tab) tab.opener = null;
    }
    const result = await follow();
    if (!('adapter' in result) || result.adapter !== 'claude-desktop') return 'unavailable';
    const state = REMOTE_CONTROL_STATES.find((candidate) => candidate === result.remoteControl);
    if (state !== 'on') return state ?? 'unavailable';
    if (!result.link || !claudeBridge.test(result.link)) return 'unavailable';
    if (native) {
      const handoff = openNativeSessionLink(result.link);
      if (!handoff) return 'unavailable';
      await handoff;
    } else {
      if (!tab || tab.closed) return 'unavailable';
      tab.location.replace(result.link);
    }
    opened = true;
    return 'on';
  } catch {
    return 'unavailable';
  } finally {
    if (!opened) tab?.close();
  }
}
