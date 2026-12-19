import { useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import { connectionManager } from '../lib/connection-manager';
import { connectionState } from '../lib/state';

export interface UseInputDraftResult {
  content: string;
  loadState: 'loading' | 'ready' | 'failed';
  setContent: (content: string) => void;
  isSavedDraft: (targetSessionId: string, content: string) => boolean;
  readSavedDraft: (targetSessionId: string) => string | undefined;
  clear: () => void;
  clearSubmitted: (targetSessionId: string, expected: string) => Promise<void>;
  holdDraftAdoption: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function useInputDraft(
  sessionId: string,
  debounceMs = 250,
  flushOnUnmount = false
): UseInputDraftResult {
  const contentSignal = useSignal('');
  const loaded = useSignal<{ scope: string; state: UseInputDraftResult['loadState'] }>({
    scope: sessionId,
    state: 'loading',
  });
  const flushSessionIdRef = useRef(sessionId);
  flushSessionIdRef.current = sessionId;
  const draftSaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const currentSessionIdRef = useRef(sessionId);
  const initialLoadSettledRef = useRef<string | null>(null);
  const lastSeenContentRef = useRef<{
    sessionId: string | null;
    content: string;
    cleared?: boolean;
  }>({ sessionId: null, content: '' });
  const lastNonEmptyContentRef = useRef<{ sessionId: string | null; content: string }>({
    sessionId: null,
    content: '',
  });
  const lastLoadedDraftRef = useRef<string>('');
  const lastSavedDraftsRef = useRef(new Map<string, string>());
  const pendingDraftSavesRef = useRef(new Map<string, Promise<void>>());
  const deferredVoiceAdoptRef = useRef<string | null>(null);
  const submissionHoldsRef = useRef(0);
  const pendingUnmountFlushRef = useRef<(() => void) | null>(null);
  const loadRequestSeqRef = useRef(0);

  const loadDraft = useCallback(
    (
      targetSessionId: string,
      isCancelled: () => boolean,
      onResult?: (ok: boolean, applied?: boolean, draft?: string, voicePending?: string) => void,
      applyGuard?: () => boolean
    ): void => {
      const requestSeq = ++loadRequestSeqRef.current;
      const publish = (state: UseInputDraftResult['loadState']) => {
        if (
          !isCancelled() &&
          currentSessionIdRef.current === targetSessionId &&
          loadRequestSeqRef.current === requestSeq
        )
          loaded.value = { scope: targetSessionId, state };
      };
      publish('loading');
      const hub = connectionManager.getHubIfConnected();
      if (!hub) {
        publish('failed');
        onResult?.(false);
        return;
      }
      hub
        .request<{
          session?: { metadata?: { inputDraft?: string; inputDraftVoicePending?: string } };
        }>('session.get', {
          sessionId: targetSessionId,
        })
        .then((response) => {
          if (isCancelled()) return;
          const draft = response.session?.metadata?.inputDraft ?? '';
          const applied =
            (applyGuard ? applyGuard() : true) && loadRequestSeqRef.current === requestSeq;
          if (applied) {
            contentSignal.value = draft;
            lastLoadedDraftRef.current = draft;
            lastSavedDraftsRef.current.set(targetSessionId, draft);
            if (draft.trim() !== '') {
              lastNonEmptyContentRef.current = { sessionId: targetSessionId, content: draft };
            }
          }
          publish('ready');
          onResult?.(
            true,
            applied,
            draft,
            response.session?.metadata?.inputDraftVoicePending ?? ''
          );
        })
        .catch(() => {
          if (isCancelled()) return;
          publish('failed');
          onResult?.(false);
        });
    },
    [contentSignal, loaded]
  );

  const issueAdoptionRefresh = useCallback(
    (targetSessionId: string): void => {
      if (submissionHoldsRef.current > 0) {
        deferredVoiceAdoptRef.current = targetSessionId;
        return;
      }
      const adoptable = (): boolean => {
        const current = contentSignal.peek();
        return current === '' || current === lastLoadedDraftRef.current;
      };
      if (!adoptable()) {
        deferredVoiceAdoptRef.current = targetSessionId;
        return;
      }
      loadDraft(
        targetSessionId,
        () => currentSessionIdRef.current !== targetSessionId,
        (ok, applied, draft, voicePending) => {
          if (currentSessionIdRef.current !== targetSessionId) return;
          if (!ok || !applied) {
            deferredVoiceAdoptRef.current = targetSessionId;
            return;
          }
          deferredVoiceAdoptRef.current = null;
          if (!draft) return;
          const pendingTrimmed = (voicePending ?? '').trim();
          if (pendingTrimmed !== '' && !draft.includes(pendingTrimmed)) {
            deferredVoiceAdoptRef.current = targetSessionId;
            return;
          }
          lastSeenContentRef.current = { sessionId: targetSessionId, content: draft };
          if (draftSaveTimeoutRef.current) {
            clearTimeout(draftSaveTimeoutRef.current);
            draftSaveTimeoutRef.current = null;
          }
          if (flushOnUnmount) return;
          const hubNow = connectionManager.getHubIfConnected();
          if (!hubNow) {
            deferredVoiceAdoptRef.current = targetSessionId;
            return;
          }
          hubNow
            .request('session.update', {
              sessionId: targetSessionId,
              metadata: { inputDraft: draft },
            })
            .catch(() => {
              deferredVoiceAdoptRef.current = targetSessionId;
            });
        },
        adoptable
      );
    },
    [contentSignal, loadDraft, flushOnUnmount]
  );

  const holdDraftAdoption = useCallback(
    async <T>(fn: () => Promise<T>): Promise<T> => {
      submissionHoldsRef.current += 1;
      try {
        return await fn();
      } finally {
        submissionHoldsRef.current -= 1;
        if (submissionHoldsRef.current === 0) {
          const flush = pendingUnmountFlushRef.current;
          pendingUnmountFlushRef.current = null;
          flush?.();
          const live = currentSessionIdRef.current;
          if (live && deferredVoiceAdoptRef.current === live && contentSignal.peek() === '') {
            deferredVoiceAdoptRef.current = null;
            issueAdoptionRefresh(live);
          }
        }
      }
    },
    [contentSignal, issueAdoptionRefresh]
  );

  useEffect(() => {
    if (!sessionId) {
      contentSignal.value = '';
      return;
    }

    initialLoadSettledRef.current = null;
    currentSessionIdRef.current = sessionId;

    contentSignal.value = '';
    lastLoadedDraftRef.current = '';

    let cancelled = false;
    const adoptable = (): boolean => {
      const current = contentSignal.peek();
      return current === '' || current === lastLoadedDraftRef.current;
    };
    loadDraft(
      sessionId,
      () => cancelled,
      (ok, applied, draft, voicePending) => {
        if (cancelled) return;
        if (!ok) deferredVoiceAdoptRef.current = sessionId;
        const pendingTrimmed = (voicePending ?? '').trim();
        if (!applied) {
          if (pendingTrimmed !== '') {
            deferredVoiceAdoptRef.current = sessionId;
          }
          return;
        }
        initialLoadSettledRef.current = sessionId;
        if (pendingTrimmed !== '' && draft && !draft.includes(pendingTrimmed)) {
          deferredVoiceAdoptRef.current = sessionId;
        }
      },
      adoptable
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId, contentSignal, loadDraft]);

  useEffect(() => {
    if (!sessionId) return;
    let unsubEvent: (() => void) | null = null;
    const register = (): void => {
      if (unsubEvent) return;
      const hub = connectionManager.getHubIfConnected();
      if (!hub) return;
      unsubEvent = hub.onEvent(
        'session.voiceLanded',
        (data: { sessionId?: string }, context?: { channel?: string }) => {
          if (context?.channel !== `session:${sessionId}`) return;
          if (currentSessionIdRef.current !== sessionId) return;
          issueAdoptionRefresh(sessionId);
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
      if (deferredVoiceAdoptRef.current === sessionId) {
        deferredVoiceAdoptRef.current = null;
        issueAdoptionRefresh(sessionId);
      }
    });
    return () => {
      unsubscribeConnection();
      if (unsubEvent) unsubEvent();
    };
  }, [sessionId, issueAdoptionRefresh]);

  useEffect(() => {
    const content = contentSignal.value;

    if (!sessionId) return;
    if (draftSaveTimeoutRef.current) {
      clearTimeout(draftSaveTimeoutRef.current);
      draftSaveTimeoutRef.current = null;
    }
    if (prevSessionIdRef.current && prevSessionIdRef.current !== sessionId) {
      const prevSessionId = prevSessionIdRef.current;
      const last = lastSeenContentRef.current;
      const flushContent = last.sessionId === prevSessionId ? last.content.trim() : '';
      const wasCleared = last.sessionId === prevSessionId && !!last.cleared;
      prevSessionIdRef.current = sessionId;
      if (!flushContent && !wasCleared) return;
      const hub = connectionManager.getHubIfConnected();
      if (!hub) return;
      if (flushOnUnmount && wasCleared) {
        const prior = lastNonEmptyContentRef.current;
        if (prior.sessionId === prevSessionId && prior.content.trim())
          void hub
            .request('session.clearInputDraftIf', {
              sessionId: prevSessionId,
              expected: prior.content.trim(),
            })
            .catch(() => {});
        return;
      }
      if (
        flushOnUnmount &&
        lastSavedDraftsRef.current.get(prevSessionId) === flushContent &&
        !pendingDraftSavesRef.current.has(prevSessionId)
      )
        return;
      const save = hub
        .request('session.update', {
          sessionId: prevSessionId,
          metadata: {
            inputDraft: flushContent || null,
          },
        })
        .then(() => {
          if (flushOnUnmount) lastSavedDraftsRef.current.set(prevSessionId, flushContent);
        });
      const priorSave = pendingDraftSavesRef.current.get(prevSessionId);
      const pending =
        flushOnUnmount && priorSave
          ? Promise.all([priorSave.catch(() => {}), save.catch(() => {})]).then(() => {})
          : save;
      if (flushOnUnmount) pendingDraftSavesRef.current.set(prevSessionId, pending);
      void pending
        .catch(() => {})
        .finally(() => {
          if (pendingDraftSavesRef.current.get(prevSessionId) === pending)
            pendingDraftSavesRef.current.delete(prevSessionId);
        });
      return;
    }
    prevSessionIdRef.current = sessionId;

    const trimmedContent = content.trim();

    if (trimmedContent === '') {
      if (initialLoadSettledRef.current !== sessionId) return;
      lastSeenContentRef.current = { sessionId, content: '', cleared: true };
      const hub = connectionManager.getHubIfConnected();
      if (hub) {
        const settleCleared = (): void => {
          if (lastSeenContentRef.current.sessionId === sessionId) {
            lastSeenContentRef.current = { sessionId, content: '' };
          }
        };
        const clearTyping = (): void => {
          hub
            .request('session.update', {
              sessionId,
              metadata: {
                inputDraft: null,
              },
            })
            .then(settleCleared)
            .catch(() => {});
        };
        const prior = lastNonEmptyContentRef.current;
        if (prior && prior.sessionId === sessionId && prior.content.trim() !== '') {
          const clearLatest = async () => {
            if (flushOnUnmount) await pendingDraftSavesRef.current.get(sessionId)?.catch(() => {});
            const result = await hub.request<{ cleared?: boolean }>('session.clearInputDraftIf', {
              sessionId,
              expected: prior.content,
            });
            const saved = lastSavedDraftsRef.current.get(sessionId);
            if (
              flushOnUnmount &&
              result?.cleared === false &&
              saved &&
              saved !== prior.content.trim()
            )
              return hub.request<{ cleared?: boolean }>('session.clearInputDraftIf', {
                sessionId,
                expected: saved,
              });
            return result;
          };
          void clearLatest()
            .then((res) => {
              if (res?.cleared) {
                settleCleared();
                return;
              }
              if (!flushOnUnmount) clearTyping();
            })
            .catch(() => {
              if (!flushOnUnmount) clearTyping();
            });
        } else {
          clearTyping();
        }
      }
      if (deferredVoiceAdoptRef.current === sessionId) {
        deferredVoiceAdoptRef.current = null;
        issueAdoptionRefresh(sessionId);
      }
      return;
    }

    initialLoadSettledRef.current = sessionId;
    lastSeenContentRef.current = { sessionId, content };
    lastNonEmptyContentRef.current = { sessionId, content };
    if (
      flushOnUnmount &&
      lastSavedDraftsRef.current.get(sessionId) === trimmedContent &&
      !pendingDraftSavesRef.current.has(sessionId)
    )
      return;
    draftSaveTimeoutRef.current = setTimeout(async () => {
      if (contentSignal.peek() !== content) return;
      const hub = connectionManager.getHubIfConnected();
      if (!hub) return;

      const save = hub
        .request('session.update', {
          sessionId,
          metadata: {
            inputDraft: trimmedContent,
          },
        })
        .then(() => {
          lastSavedDraftsRef.current.set(sessionId, trimmedContent);
        });
      const priorSave = pendingDraftSavesRef.current.get(sessionId);
      const pending = priorSave
        ? Promise.all([priorSave.catch(() => {}), save.catch(() => {})]).then(() => {})
        : save;
      pendingDraftSavesRef.current.set(sessionId, pending);
      try {
        await pending;
      } catch {
      } finally {
        if (pendingDraftSavesRef.current.get(sessionId) === pending)
          pendingDraftSavesRef.current.delete(sessionId);
      }
    }, debounceMs);

    return () => {
      if (draftSaveTimeoutRef.current) {
        clearTimeout(draftSaveTimeoutRef.current);
        draftSaveTimeoutRef.current = null;
      }
    };
  }, [sessionId, contentSignal.value, contentSignal, flushOnUnmount]);

  useLayoutEffect(() => {
    const flush = () => {
      if (!flushOnUnmount) return;
      const last = lastSeenContentRef.current;
      const renderedSession = flushSessionIdRef.current;
      const content = renderedSession ? contentSignal.peek() : last.content;
      if (
        !last.sessionId ||
        last.sessionId !== currentSessionIdRef.current ||
        (renderedSession && last.sessionId !== renderedSession)
      )
        return;
      const hub = connectionManager.getHubIfConnected();
      if (!hub) return;
      if (!content.trim()) {
        if (!renderedSession || !last.cleared) return;
        const prior = lastNonEmptyContentRef.current;
        if (prior.sessionId !== last.sessionId || !prior.content.trim()) return;
        void hub
          .request('session.clearInputDraftIf', {
            sessionId: last.sessionId,
            expected: prior.content.trim(),
          })
          .catch(() => {});
        return;
      }
      if (
        lastSavedDraftsRef.current.get(last.sessionId) === content.trim() &&
        !pendingDraftSavesRef.current.has(last.sessionId)
      )
        return;
      void hub
        .request('session.update', {
          sessionId: last.sessionId,
          metadata: { inputDraft: content.trim() },
        })
        .catch(() => {});
    };
    return () => {
      if (submissionHoldsRef.current > 0) pendingUnmountFlushRef.current = flush;
      else flush();
    };
  }, [contentSignal, flushOnUnmount]);

  const setContent = useCallback(
    (newContent: string) => {
      contentSignal.value = newContent;
    },
    [contentSignal]
  );

  const clear = useCallback(() => {
    contentSignal.value = '';
  }, [contentSignal]);

  const clearSubmitted = useCallback(
    async (targetSessionId: string, expected: string) => {
      if (!targetSessionId || !expected.trim()) return;
      const last = lastSeenContentRef.current;
      const ownsSubmitted = last.sessionId === targetSessionId && last.content === expected;
      if (ownsSubmitted) {
        lastSeenContentRef.current = { sessionId: targetSessionId, content: '', cleared: true };
        if (currentSessionIdRef.current === targetSessionId) contentSignal.value = '';
      }
      const hub = connectionManager.getHubIfConnected();
      if (hub) {
        const clearSavedDraft = async () => {
          await pendingDraftSavesRef.current.get(targetSessionId)?.catch(() => {});
          const saved = lastSavedDraftsRef.current.get(targetSessionId);
          const result = await hub.request<{ cleared?: boolean }>('session.clearInputDraftIf', {
            sessionId: targetSessionId,
            expected: expected.trim(),
          });
          if (!result?.cleared && ownsSubmitted && saved && saved !== expected.trim())
            await hub.request('session.clearInputDraftIf', {
              sessionId: targetSessionId,
              expected: saved,
            });
        };
        await clearSavedDraft().catch(() => {});
      }
    },
    [contentSignal]
  );

  return useMemo(
    () => ({
      get content() {
        return contentSignal.value;
      },
      get loadState() {
        return loaded.value.scope === sessionId ? loaded.value.state : 'loading';
      },
      setContent,
      readSavedDraft: (targetSessionId) => lastSavedDraftsRef.current.get(targetSessionId),
      isSavedDraft: (targetSessionId, content) =>
        lastSavedDraftsRef.current.get(targetSessionId) === content.trim() &&
        !pendingDraftSavesRef.current.has(targetSessionId),
      clear,
      clearSubmitted,
      holdDraftAdoption,
    }),
    [contentSignal, loaded, sessionId, setContent, clear, clearSubmitted, holdDraftAdoption]
  );
}
