import { useEffect, useRef } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import { connectionState } from '../lib/state.ts';
import { neoVoiceAdoption, neoVoiceClearExpected } from './neo-voice-adoption.ts';

export function useNeoVoiceRecovery(
  sessionId: string | null,
  draftValue: string,
  readDraft: () => string,
  writeDraft: (text: string) => void,
  persistRecoveredDraft = true,
  enabled = true
): void {
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const readRef = useRef(readDraft);
  readRef.current = readDraft;
  const writeRef = useRef(writeDraft);
  writeRef.current = writeDraft;
  const adoptedRef = useRef<{ sessionId: string; draft: string } | null>(null);
  const ownerRef = useRef(sessionId);
  if (ownerRef.current !== sessionId) {
    ownerRef.current = sessionId;
    adoptedRef.current = null;
  }

  const clearDaemonDraft = (): Promise<void> => {
    if (!sessionId) return Promise.resolve();
    const adopted = adoptedRef.current;
    const expected = neoVoiceClearExpected({
      enabled: enabledRef.current,
      sessionId,
      adopted,
      composer: readRef.current(),
    });
    if (expected === null) return Promise.resolve();
    const hub = connectionManager.getHubIfConnected();
    if (!hub) return Promise.resolve();
    return hub
      .request<{ cleared?: boolean }>('session.clearInputDraftIf', {
        sessionId,
        expected,
      })
      .then((result) => {
        if (result?.cleared !== false && adoptedRef.current === adopted) adoptedRef.current = null;
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (draftValue.trim() !== '') return;
    void clearDaemonDraft();
  }, [draftValue, sessionId, enabled]);

  useEffect(() => {
    if (!sessionId || !enabled) return;
    let cancelled = false;
    let unsubEvent: (() => void) | null = null;

    const adopt = async (): Promise<void> => {
      if (!enabledRef.current) return;
      const hub = connectionManager.getHubIfConnected();
      if (!hub) return;
      try {
        const response = await hub.request<{ session?: { metadata?: { inputDraft?: string } } }>(
          'session.get',
          { sessionId }
        );
        if (cancelled || !enabledRef.current || ownerRef.current !== sessionId) return;
        const decision = neoVoiceAdoption({
          sessionId,
          daemonDraft: response.session?.metadata?.inputDraft,
          adopted: adoptedRef.current,
          composer: readRef.current(),
        });
        if (!decision) return;
        const { adopt: composed } = decision;
        adoptedRef.current = { sessionId, draft: composed };
        writeRef.current(composed);
        if (!persistRecoveredDraft) return;
        await hub.request('session.update', {
          sessionId,
          metadata: { inputDraft: composed },
        });
      } catch {
        return;
      }
    };

    const register = (): void => {
      if (unsubEvent) return;
      const hub = connectionManager.getHubIfConnected();
      if (!hub) return;
      unsubEvent = hub.onEvent(
        'session.voiceLanded',
        (data: { sessionId?: string }, context?: { channel?: string }) => {
          if (context?.channel !== `session:${sessionId}`) return;
          void adopt();
        }
      );
    };

    register();
    const unsubscribeConnection = connectionState.subscribe(() => {
      if (unsubEvent) {
        unsubEvent();
        unsubEvent = null;
      }
      register();
      void adopt();
      void clearDaemonDraft();
    });
    void adopt();

    return () => {
      cancelled = true;
      unsubscribeConnection();
      if (unsubEvent) unsubEvent();
    };
  }, [sessionId, persistRecoveredDraft, enabled]);
}
