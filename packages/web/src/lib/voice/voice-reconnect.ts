import { connectionManager } from '../connection-manager.ts';
import { connectionState } from '../state.ts';

export const VOICE_DISCONNECTED_HANDOFF = 'Voice submit handed off to the reconnect outbox';

export function disconnectAwareVoiceDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const settle = (failed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      if (failed) reject(new Error(VOICE_DISCONNECTED_HANDOFF));
      else resolve();
    };
    const timer = setTimeout(() => settle(false), ms);
    unsubscribe = connectionState.subscribe((state) => {
      if (state !== 'connected') settle(true);
    });
    if (settled) unsubscribe();
    if (!connectionManager.getHubIfConnected()) settle(true);
  });
}
