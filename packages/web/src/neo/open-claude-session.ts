import {
  REMOTE_CONTROL_STATES,
  isClaudeRemoteControlUrl,
  type RemoteControlState,
} from '@hyperneo/shared/types/remote-control';
import { hasNativeSessionLinkOpener, openNativeSessionLink } from '../lib/runtime-capabilities.ts';

const CLAUDE_APP_HANDOFF_MS = 1500;

export function opensInClaudeDesktop(): boolean {
  return (
    hasNativeSessionLinkOpener() ||
    typeof window.matchMedia !== 'function' ||
    !window.matchMedia('(pointer: coarse)').matches
  );
}

export function openInClaudeDesktop(sessionId: string): Promise<boolean> {
  return handToClaudeDesktop(`claude://claude.ai/epitaxy/${encodeURIComponent(sessionId)}`);
}

async function handToClaudeDesktop(link: string): Promise<boolean> {
  if (hasNativeSessionLinkOpener())
    return (
      (await openNativeSessionLink(link)?.then(
        () => true,
        () => false
      )) ?? false
    );
  return new Promise((resolve) => {
    const done = (handled: boolean) => {
      clearTimeout(timer);
      window.removeEventListener('blur', left);
      document.removeEventListener('visibilitychange', left);
      resolve(handled);
    };
    const left = () => done(true);
    const timer = setTimeout(() => done(false), CLAUDE_APP_HANDOFF_MS);
    window.addEventListener('blur', left);
    document.addEventListener('visibilitychange', left);
    window.location.assign(link);
  });
}

type FollowedSession =
  | { adapter: string; link: string | null; remoteControl?: RemoteControlState | boolean }
  | { ok: false; detail?: string };

export async function openCheckedClaudeSession(
  follow: () => Promise<FollowedSession>,
  website = false
): Promise<{
  state: RemoteControlState | 'unavailable';
  opened: boolean;
  popupBlocked?: true;
  appMissed?: true;
  detail?: string;
}> {
  const native = hasNativeSessionLinkOpener();
  const desktopApp = !website && opensInClaudeDesktop();
  let state: RemoteControlState | 'unavailable' = 'unavailable';
  let tab: Window | null = null;
  let opened = false;
  try {
    if (!native && !desktopApp) {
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
    if (desktopApp) {
      opened = await handToClaudeDesktop(result.link.replace('https:', 'claude:'));
      if (opened) return { state, opened };
      if (!native) return { state, opened, appMissed: true };
    }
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
