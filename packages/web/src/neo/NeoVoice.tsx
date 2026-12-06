import { generateUUID } from '@hyperneo/shared';
import type { NeoPreviewReference } from '@hyperneo/shared/types/neo-preview-context';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useVoiceRecorder, isVoiceRecordingSupported } from '../hooks/useVoiceRecorder.ts';
import { requestVoiceTranscription, runVoiceSubmit } from '../lib/voice/voice-submit-pipeline.ts';
import { openVoiceStream, type VoiceLiveStream } from '../lib/voice/voice-stream.ts';
import { voiceRecorderStore } from '../lib/voice/voice-recorder-store.ts';
import { connectionManager } from '../lib/connection-manager.ts';
import {
  deleteVoiceRecord,
  putVoiceRecord,
  type VoiceRecordEntry,
} from '../lib/voice/voice-audio-store.ts';
import {
  beginInteractiveVoiceSubmit,
  endInteractiveVoiceSubmit,
  markVoiceAudioBusy,
  unmarkVoiceAudioBusy,
  isVoiceAudioBusy,
  pendingVoiceAudioRecords,
  recordingFromEntry,
  queuePendingVoiceSend,
  refreshPendingVoiceAudio,
  finalizeUnmountedRecording,
  type VoiceSendOutcome,
} from '../lib/voice/voice-audio-outbox.ts';
import { VoiceWaveform } from '../components/voice/VoiceWaveform.tsx';
import { Spinner } from '../components/ui/Spinner.tsx';
import { PendingVoiceAudioTray } from '../components/voice/PendingVoiceAudioTray.tsx';
import { Button } from '../components/ui/Button.tsx';
import { NeoIcon } from './NeoIcon.tsx';
import { t } from '../lib/i18n/index.ts';
import { useNeoVoiceSettings } from './useNeoVoiceSettings.ts';

export type VoicePhase = 'idle' | 'starting' | 'recording' | 'working' | 'sending' | 'drafting';
type VoiceSendSnapshot = Pick<VoiceRecordEntry, 'sendDraft' | 'sendContext' | 'previewContext'>;

export function NeoVoice({
  sessionId,
  connected,
  draftText,
  onTranscript,
  onInterim,
  onSendVoice,
  onPrepareSend,
  onSendHandle,
  onError,
  onPhase,
  door,
  previewContext,
  onPreviewCapture,
}: {
  previewContext?: NeoPreviewReference;
  onPreviewCapture?: () => void;
  door?: 'session';
  sessionId: string;
  connected: boolean;
  draftText: string;
  onTranscript: (text: string) => void;
  onInterim?: (text: string) => void;
  onPrepareSend?: () => VoiceSendSnapshot;
  onSendVoice: (text: string, recordId: string) => Promise<VoiceSendOutcome>;
  onSendHandle: (finish: ((intent: 'draft' | 'send') => void) | null) => void;
  onError: (message: string) => void;
  onPhase: (phase: VoicePhase) => void;
}) {
  const enabled = useNeoVoiceSettings();
  const [streamFormat, setStreamFormat] = useState<'opus' | 'pcm16' | 'batch' | null>(null);
  const delivery = useRef({ onSendVoice, onPrepareSend, onTranscript });
  delivery.current = { onSendVoice, onPrepareSend, onTranscript };
  type VoiceTask = {
    id: string;
    intent: 'draft' | 'send';
    persisted: Promise<void>;
    upgrade?: Promise<boolean>;
    cancelled: boolean;
    delivering: boolean;
    live: VoiceLiveStream | null;
  };
  const pending = useRef(new Map<string, VoiceTask>());
  const [background, setBackground] = useState<VoiceTask>();
  const updateBackground = () => {
    const last = Array.from(pending.current.values()).at(-1);
    if (mounted.current) setBackground(last && { ...last });
  };
  const mounted = useRef(true);
  const recorder = useVoiceRecorder(sessionId, { autoAdopt: false });
  const latest = useRef(recorder);
  latest.current = recorder;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const liveStream = useRef<VoiceLiveStream | null>(null);
  const interim = useRef(onInterim);
  const recordingDraft = useRef<VoiceSendSnapshot | null>(null);
  const captureDraft = (): VoiceSendSnapshot => ({
    sendDraft: draftText,
    ...(previewContext && door !== 'session' ? { previewContext: { ...previewContext } } : {}),
  });
  interim.current = onInterim;
  function takeLiveStream(): VoiceLiveStream | null {
    const live = liveStream.current;
    liveStream.current = null;
    return live;
  }
  function dropLiveStream() {
    takeLiveStream()?.close();
    interim.current?.('');
  }
  const active = recorder.isRecording || recorder.isStarting || recorder.durationLimitHit;
  const phase: VoicePhase = recorder.isStarting
    ? 'starting'
    : recorder.isRecording
      ? 'recording'
      : active
        ? 'working'
        : background
          ? background.intent === 'send'
            ? 'sending'
            : 'drafting'
          : 'idle';
  const records = pendingVoiceAudioRecords.value.filter((entry) => entry.sessionId === sessionId);
  const finishFromComposer = useRef<(intent: 'draft' | 'send') => void>(() => {});
  useEffect(() => {
    void refreshPendingVoiceAudio();
  }, []);
  useEffect(() => {
    onPhase(phase);
  }, [phase, onPhase]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      dropLiveStream();
      void finalizeUnmountedRecording(sessionIdRef.current, latest.current.ownerId);
    };
  }, []);

  async function start() {
    setStreamFormat(null);
    const snapshot = captureDraft();
    recordingDraft.current = snapshot;
    onPreviewCapture?.();
    try {
      await recorder.start();
      const hub = connectionManager.getHubIfConnected();
      if (!hub || !latest.current.isRecording) return;
      dropLiveStream();
      const currentCapture = () => mounted.current && recordingDraft.current === snapshot;
      const onText = (text: string) => {
        if (currentCapture()) interim.current?.(text);
      };
      const live = openVoiceStream(hub, onText, {
        onFormat: (format) => {
          if (currentCapture()) setStreamFormat(format);
        },
        onError: (error) => {
          if (mounted.current)
            onError(
              `Live transcription failed: ${error.message}. The recording will use batch transcription.`
            );
        },
      });
      liveStream.current = live;
      voiceRecorderStore.setPcmTap(live.push);
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Could not open the microphone.');
    }
  }

  async function deliverSendIntent(task: { delivering: boolean }, recordId: string, text: string) {
    task.delivering = true;
    updateBackground();
    const sendVoice =
      sessionIdRef.current === sessionId ? delivery.current.onSendVoice : onSendVoice;
    const outcome = await sendVoice(text, recordId);
    if (outcome.kind === 'refused') {
      onError(outcome.reason);
      if (outcome.retained) return;
    } else if (outcome.kind === 'unconfirmed') {
      onError('Could not send that recording. It is saved below so you can retry.');
      return;
    }
    await deleteVoiceRecord(recordId);
  }

  async function transcribe(intent: 'draft' | 'send' = 'draft', entry?: VoiceRecordEntry) {
    if (entry && isVoiceAudioBusy(entry.id)) return;
    const id = entry?.id ?? generateUUID();
    const live = entry ? null : takeLiveStream();
    let persisted: () => void = () => {};
    const task: VoiceTask = {
      id,
      intent,
      live,
      cancelled: false,
      delivering: false,
      persisted: new Promise<void>((resolve) => {
        persisted = resolve;
      }),
    };
    pending.current.set(id, task);
    updateBackground();
    markVoiceAudioBusy(id);
    beginInteractiveVoiceSubmit();
    const captured: VoiceSendSnapshot =
      entry ??
      (intent === 'send'
        ? (delivery.current.onPrepareSend?.() ?? recordingDraft.current ?? captureDraft())
        : (recordingDraft.current ?? captureDraft()));
    if (!entry) {
      recordingDraft.current = null;
      interim.current?.('');
    }
    try {
      if (intent === 'send' && entry?.sendText) {
        await deliverSendIntent(task, entry.id, entry.sendText);
        return;
      }
      const recording = await (entry ? recordingFromEntry(entry) : recorder.stop());
      const result = await runVoiceSubmit(
        {
          sessionId,
          mode: 'stay',
          retrySilent: !!entry,
          intent,
          sendDraft: captured.sendDraft ?? '',
          ...(captured.sendContext ? { sendContext: captured.sendContext } : {}),
          door,
          ...(captured.previewContext ? { previewContext: captured.previewContext } : {}),
        },
        {
          putRecord: async (record) => {
            try {
              return await putVoiceRecord(record);
            } finally {
              persisted();
            }
          },
          stopRecording: async () => recording,
          transcribe: async (recording) => {
            if (task.cancelled) return { text: '' };
            try {
              const text = live ? await live.finish() : null;
              if (task.cancelled) return { text: '' };
              const result =
                text === null ? await requestVoiceTranscription(recording, id) : { text };
              return task.cancelled ? { text: '' } : result;
            } catch (error) {
              if (task.cancelled) return { text: '' };
              throw error;
            }
          },
          generateId: () => id,
          isMounted: () => mounted.current,
          currentSessionId: () => sessionId,
        }
      );
      if (task.cancelled) return;
      if (result.kind === 'routed') {
        if ('transcript' in result.outcome) {
          const upgraded = task.upgrade ? await task.upgrade : true;
          if (task.cancelled) return;
          if (!upgraded) {
            onError('Could not save the send request. Your recording is kept so you can retry.');
            return;
          }
          if (task.intent === 'send') {
            await deliverSendIntent(task, result.recordId, result.outcome.transcript);
          } else {
            const append =
              sessionIdRef.current === sessionId ? delivery.current.onTranscript : onTranscript;
            append(result.outcome.transcript);
            await deleteVoiceRecord(result.recordId);
          }
        } else if (result.outcome.reason) onError(result.outcome.reason);
      } else if (result.kind === 'silent-recording')
        onError('I didn’t hear anything. Try speaking closer to the microphone.');
      else
        onError(
          `${result.message}${result.persisted && !result.dequeued ? ' Your recording is saved below. You can retry.' : ''}`
        );
    } catch (error) {
      if (!task.cancelled)
        onError(error instanceof Error ? error.message : 'Could not transcribe the recording.');
    } finally {
      live?.close();
      persisted();
      if (!task.cancelled) {
        pending.current.delete(id);
        updateBackground();
        endInteractiveVoiceSubmit();
        unmarkVoiceAudioBusy(id);
      }
      void refreshPendingVoiceAudio();
    }
  }

  async function cancelRecording() {
    recordingDraft.current = null;
    dropLiveStream();
    await recorder.cancel();
  }

  async function cancelTranscription(task: VoiceTask) {
    if (task.cancelled || task.delivering) return;
    task.cancelled = true;
    const closing = task.live?.close();
    try {
      await task.persisted;
      if (task.upgrade) await task.upgrade;
      await deleteVoiceRecord(task.id);
      try {
        await closing;
        const hub = connectionManager.getHubIfConnected();
        if (hub) await hub.request('voice.transcribe.cancel', { transcriptionId: task.id });
      } catch (error) {
        if (mounted.current)
          onError(error instanceof Error ? error.message : 'Could not stop server transcription.');
      }
    } finally {
      pending.current.delete(task.id);
      updateBackground();
      endInteractiveVoiceSubmit();
      unmarkVoiceAudioBusy(task.id);
      void refreshPendingVoiceAudio();
    }
  }

  useEffect(() => {
    if (recorder.durationLimitHit) void transcribe('draft');
  }, [recorder.durationLimitHit]);

  finishFromComposer.current = (intent) => {
    if (recorder.isStarting) return;
    if (recorder.isRecording || recorder.durationLimitHit) {
      void transcribe(intent);
      return;
    }
    const task = Array.from(pending.current.values()).at(-1);
    if (task?.cancelled) return;
    if (task && intent === 'send') {
      if (task.intent === 'send') return;
      task.intent = 'send';
      updateBackground();
      const snapshot = delivery.current.onPrepareSend?.() ?? captureDraft();
      task.upgrade = task.persisted
        .then(() => queuePendingVoiceSend(task.id, snapshot))
        .catch(() => false);
      return;
    }
  };
  useEffect(() => {
    onSendHandle((intent) => finishFromComposer.current(intent));
    return () => onSendHandle(null);
  }, [onSendHandle]);

  if (!enabled && !active && !background && !records.length) return null;
  return (
    <>
      {(records.length > 0 || (!active && background)) && (
        <div class="absolute bottom-full left-0 right-0 mb-2 flex flex-col items-end gap-2">
          {records.length > 0 && (
            <PendingVoiceAudioTray
              className="w-full"
              records={records}
              resendingId={background?.id ?? null}
              isBusy={(id) => !connected || active || isVoiceAudioBusy(id)}
              onResend={(entry) => void transcribe(entry.intent ?? 'draft', entry)}
              onDelete={(entry) => {
                void deleteVoiceRecord(entry.id).then(refreshPendingVoiceAudio);
              }}
            />
          )}
          {!active && background && (
            <span class="flex items-center gap-1 rounded-full bg-bg px-2 text-xs text-fg-muted shadow-composer">
              <span role="status" data-testid="voice-transcribing">
                {t('composer.transcribing')}
              </span>
              <button
                type="button"
                class="h-8 w-8 disabled:opacity-40"
                disabled={background.delivering}
                aria-label="Cancel transcription"
                onClick={() => {
                  const task = pending.current.get(background.id);
                  if (task) void cancelTranscription(task);
                }}
              >
                ×
              </button>
            </span>
          )}
        </div>
      )}
      {recorder.isRecording && !recorder.isStarting ? (
        <div class="flex min-w-0 flex-1 items-center gap-4">
          <div class="min-w-0 flex-1">
            <VoiceWaveform
              appearance="neo"
              getLevel={recorder.getLevel}
              startedAt={recorder.recordingStartedAt}
              onCancel={() => void cancelRecording()}
            />
          </div>
          {recorder.isRecording && streamFormat && streamFormat !== 'opus' && (
            <span
              role="status"
              class="shrink-0 text-xs text-fg-muted"
              title={
                streamFormat === 'pcm16'
                  ? 'Opus unavailable; using PCM16'
                  : 'Using batch transcription'
              }
            >
              {streamFormat === 'pcm16' ? 'PCM16' : 'Batch'}
            </span>
          )}
          <button
            type="button"
            class="neo-composer-turn-control group grid h-11 w-11 shrink-0 place-items-center focus-visible:outline-none"
            onClick={() => void transcribe('draft')}
            aria-label="Stop recording and keep the text as a draft"
            title="Stop — transcribe into an editable draft, never send"
          >
            <span class="grid h-8 w-10 place-items-center rounded-control bg-danger text-recording-control-fg transition group-focus-visible:ring-2 group-focus-visible:ring-accent group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-bg">
              <NeoIcon name="stop" class="!h-3.5 !w-3.5" />
            </span>
          </button>
        </div>
      ) : (
        (enabled || recorder.isStarting) && (
          <Button
            size="sm"
            class="h-11 w-11 min-w-11 shrink-0 px-0 !rounded-full !text-fg-muted"
            variant="ghost"
            disabled={!recorder.isStarting && (!connected || !isVoiceRecordingSupported())}
            title={
              recorder.isStarting
                ? 'Cancel microphone startup'
                : isVoiceRecordingSupported()
                  ? 'Dictate a draft'
                  : 'Voice needs HTTPS or localhost'
            }
            onClick={() => void (recorder.isStarting ? cancelRecording() : start())}
            aria-label={recorder.isStarting ? 'Cancel microphone startup' : 'Start voice input'}
            aria-busy={recorder.isStarting}
          >
            {recorder.isStarting ? (
              <Spinner className="motion-reduce:animate-none" />
            ) : (
              <NeoIcon name="mic" class="!h-6 !w-6" />
            )}
          </Button>
        )
      )}
    </>
  );
}
