import { generateUUID } from '@hyperneo/shared';
import type { NeoPreviewReference } from '@hyperneo/shared/types/neo-preview-context';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useVoiceRecorder, isVoiceRecordingSupported } from '../hooks/useVoiceRecorder.ts';
import { requestVoiceTranscription, runVoiceSubmit } from '../lib/voice/voice-submit-pipeline.ts';
import { VoiceLiveStream } from '../lib/voice/voice-live-stream.ts';
import { voiceRecorderStore } from '../lib/voice/voice-recorder-store.ts';
import {
  disconnectAwareVoiceDelay,
  VOICE_DISCONNECTED_HANDOFF,
} from '../lib/voice/voice-reconnect.ts';
import {
  deleteVoiceRecord,
  putVoiceRecord,
  type VoiceRecordEntry,
} from '../lib/voice/voice-audio-store.ts';
import {
  beginInteractiveVoiceSubmit,
  combineVoiceSubmission,
  cancelVoiceTranscription,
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
import { keepNeoVoiceSends, markNeoVoiceSend, showNeoVoiceSend } from './neo-voice-sends.ts';
import { t } from '../lib/i18n/index.ts';
import { toast } from '../lib/toast.ts';
import { useNeoVoiceSettings } from './useNeoVoiceSettings.ts';

export type VoicePhase = 'idle' | 'starting' | 'recording' | 'working' | 'sending' | 'drafting';
type VoiceSendSnapshot = Pick<VoiceRecordEntry, 'sendDraft' | 'sendContext' | 'previewContext'>;

export function NeoVoice({
  sessionId,
  connected,
  draftText,
  onTranscript,
  onSendVoice,
  onPrepareSend,
  onSendHandle,
  onError,
  onPhase,
  onLiveText,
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
  onPrepareSend?: () => VoiceSendSnapshot;
  onSendVoice: (text: string, recordId: string) => Promise<VoiceSendOutcome>;
  onSendHandle: (finish: ((intent: 'draft' | 'send') => boolean) | null) => void;
  onError: (message: string) => void;
  onPhase: (phase: VoicePhase) => void;
  onLiveText?: (text: string, finalText: string) => void;
}) {
  const enabled = useNeoVoiceSettings();
  const delivery = useRef({ onSendVoice, onPrepareSend, onTranscript });
  delivery.current = { onSendVoice, onPrepareSend, onTranscript };
  type VoiceTask = {
    id: string;
    intent: 'draft' | 'send';
    persisted: Promise<void>;
    upgrade?: Promise<boolean>;
    cancelled: boolean;
    delivering: boolean;
    live?: VoiceLiveStream | null;
  };
  const current = useRef<VoiceTask | undefined>(undefined);
  const [background, setBackground] = useState<VoiceTask>();
  const updateBackground = () => {
    const task = current.current;
    if (mounted.current) setBackground(task && { ...task });
  };
  const mounted = useRef(true);
  const recorder = useVoiceRecorder(sessionId, { autoAdopt: false });
  const latest = useRef(recorder);
  latest.current = recorder;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const recordingDraft = useRef<VoiceSendSnapshot | null>(null);
  const live = useRef<VoiceLiveStream | null>(null);
  const takeLive = () => {
    const stream = live.current;
    live.current = null;
    return stream;
  };
  const dropLive = () => {
    const stream = takeLive();
    if (!stream) return;
    voiceRecorderStore.offBlocks(stream.push);
    void stream.cancel();
  };
  const captureDraft = (): VoiceSendSnapshot => ({
    sendDraft: draftText,
    ...(previewContext && door !== 'session' ? { previewContext: { ...previewContext } } : {}),
  });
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
  const finishFromComposer = useRef<(intent: 'draft' | 'send') => boolean>(() => false);
  useEffect(() => {
    void refreshPendingVoiceAudio();
  }, []);
  useEffect(() => {
    onPhase(phase);
  }, [phase, onPhase]);
  const liveText = recorder.isRecording ? (live.current?.text.value ?? '') : '';
  const finalText = recorder.isRecording ? (live.current?.finalText.value ?? '') : '';
  useEffect(() => {
    onLiveText?.(liveText, finalText);
  }, [liveText, finalText, onLiveText]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      dropLive();
      void finalizeUnmountedRecording(sessionIdRef.current, latest.current.ownerId);
    };
  }, []);

  async function start() {
    if (current.current) return;
    recordingDraft.current = captureDraft();
    onPreviewCapture?.();
    const stream = new VoiceLiveStream();
    if (voiceRecorderStore.onBlocks(stream.push)) live.current = stream;
    try {
      await recorder.start();
    } catch (error) {
      if (live.current === stream) dropLive();
      onError(error instanceof Error ? error.message : 'Could not open the microphone.');
    }
  }

  function showSend(task: VoiceTask, captured: VoiceSendSnapshot & { sendText?: string }) {
    showNeoVoiceSend(
      { ...captured, id: task.id, sessionId, door },
      captured.sendText ??
        combineVoiceSubmission(
          captured.sendDraft ?? '',
          task.live?.text.value ?? '',
          captured.sendContext?.suffix
        ),
      captured.sendText === undefined ? 'transcribing' : 'transcribed'
    );
  }

  function failSend(id: string, message: string) {
    markNeoVoiceSend(id, 'failed', message);
    onError(message);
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
      failSend(recordId, 'Could not send that recording. It is saved below so you can retry.');
      return;
    }
    await deleteVoiceRecord(recordId);
  }

  async function transcribe(intent: 'draft' | 'send' = 'draft', entry?: VoiceRecordEntry) {
    if (current.current || (entry && isVoiceAudioBusy(entry.id))) return;
    const id = entry?.id ?? generateUUID();
    let persisted: () => void = () => {};
    const task: VoiceTask = {
      id,
      intent,
      cancelled: false,
      delivering: false,
      persisted: new Promise<void>((resolve) => {
        persisted = resolve;
      }),
      live: entry ? null : takeLive(),
    };
    current.current = task;
    updateBackground();
    markVoiceAudioBusy(id);
    beginInteractiveVoiceSubmit();
    const captured: VoiceSendSnapshot =
      entry ??
      (intent === 'send'
        ? (delivery.current.onPrepareSend?.() ?? recordingDraft.current ?? captureDraft())
        : (recordingDraft.current ?? captureDraft()));
    if (!entry) recordingDraft.current = null;
    if (intent === 'send') showSend(task, captured);
    try {
      if (intent === 'send' && entry?.sendText) {
        await deliverSendIntent(task, entry.id, entry.sendText);
        return;
      }
      const recording = await (entry ? recordingFromEntry(entry) : recorder.stop());
      if (task.live) voiceRecorderStore.offBlocks(task.live.push);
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
              const streamed = await task.live?.finish();
              if (task.cancelled) return { text: '' };
              const result = streamed ?? (await requestVoiceTranscription(recording, id));
              return task.cancelled ? { text: '' } : result;
            } catch (error) {
              if (task.cancelled) return { text: '' };
              throw error;
            }
          },
          generateId: () => id,
          delay: disconnectAwareVoiceDelay,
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
            failSend(
              id,
              'Could not save the send request. Your recording is kept so you can retry.'
            );
            return;
          }
          if (task.intent === 'send') {
            await deliverSendIntent(task, result.recordId, result.outcome.transcript);
          } else {
            const append =
              sessionIdRef.current === sessionId ? delivery.current.onTranscript : onTranscript;
            current.current = undefined;
            updateBackground();
            append(result.outcome.transcript);
            await deleteVoiceRecord(result.recordId);
          }
        } else if (result.outcome.reason) onError(result.outcome.reason);
      } else if (result.kind === 'silent-recording')
        onError('I didn’t hear anything. Try speaking closer to the microphone.');
      else
        failSend(
          id,
          `${result.message}${result.persisted && !result.dequeued ? ' Your recording is saved below. You can retry.' : ''}`
        );
    } catch (error) {
      if (task.cancelled) return;
      if (error instanceof Error && error.message === VOICE_DISCONNECTED_HANDOFF) {
        toast.info('Recording saved. Transcription will resume when reconnected.');
      } else {
        failSend(
          id,
          error instanceof Error ? error.message : 'Could not transcribe the recording.'
        );
      }
    } finally {
      persisted();
      if (!task.cancelled) {
        if (current.current === task) {
          current.current = undefined;
          updateBackground();
        }
        endInteractiveVoiceSubmit();
        unmarkVoiceAudioBusy(id);
      }
      void refreshPendingVoiceAudio();
    }
  }

  async function cancelRecording() {
    recordingDraft.current = null;
    dropLive();
    await recorder.cancel();
  }

  async function cancelTranscription(task: VoiceTask) {
    if (task.cancelled || task.delivering) return;
    task.cancelled = true;
    keepNeoVoiceSends((ask) => ask.requestId !== task.id);
    void task.live?.cancel();
    try {
      await task.persisted;
      if (task.upgrade) await task.upgrade;
      const failure = await cancelVoiceTranscription(task.id);
      if (failure && mounted.current) onError(failure);
    } finally {
      if (current.current === task) current.current = undefined;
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
    if (recorder.isStarting) return true;
    if (recorder.isRecording || recorder.durationLimitHit) {
      void transcribe(intent);
      return true;
    }
    const task = current.current;
    if (!task || intent !== 'send') return false;
    if (!task.cancelled && task.intent !== 'send') {
      task.intent = 'send';
      updateBackground();
      const snapshot = delivery.current.onPrepareSend?.() ?? captureDraft();
      showSend(task, snapshot);
      task.upgrade = task.persisted
        .then(() => queuePendingVoiceSend(task.id, snapshot))
        .catch(() => false);
    }
    return true;
  };
  useEffect(() => {
    onSendHandle((intent) => finishFromComposer.current(intent));
    return () => onSendHandle(null);
  }, [onSendHandle]);

  if (!enabled && !active && !background && !records.length) return null;
  return (
    <>
      {records.length > 0 && (
        <div class="absolute bottom-full left-0 right-0 mb-2 flex flex-col items-end gap-2">
          <PendingVoiceAudioTray
            className="w-full"
            records={records}
            resendingId={background?.id ?? null}
            isBusy={(id) => !connected || active || !!background || isVoiceAudioBusy(id)}
            onResend={(entry) => void transcribe(entry.intent ?? 'draft', entry)}
            onDelete={(entry) => {
              void deleteVoiceRecord(entry.id).then(refreshPendingVoiceAudio);
            }}
          />
        </div>
      )}
      {!active && background && (
        <div class="flex min-w-0 flex-1 items-center gap-2 text-sm text-fg-muted">
          <button
            type="button"
            class="grid h-11 w-11 shrink-0 place-items-center rounded-full hover:text-fg disabled:opacity-40"
            disabled={background.delivering}
            aria-label="Cancel transcription"
            onClick={() => {
              const task = current.current;
              if (task) void cancelTranscription(task);
            }}
          >
            ×
          </button>
          <Spinner className="shrink-0 motion-reduce:animate-none" />
          <span role="status" data-testid="voice-transcribing" class="min-w-0 truncate">
            {t('composer.transcribing')}
          </span>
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
      ) : background ? (
        <button
          type="button"
          class="neo-composer-turn-control grid h-11 w-11 shrink-0 place-items-center opacity-35"
          disabled
          aria-label="Transcribing"
          title="Transcribing — you can record again when it finishes"
        >
          <span class="grid h-8 w-10 place-items-center rounded-control bg-fill-strong text-fg-muted">
            <NeoIcon name="stop" class="!h-3.5 !w-3.5" />
          </span>
        </button>
      ) : (
        (enabled || recorder.isStarting) && (
          <Button
            size="sm"
            class="h-11 w-11 min-w-11 shrink-0 px-0 !rounded-full !text-fg-muted"
            variant="ghost"
            disabled={!recorder.isStarting && !isVoiceRecordingSupported()}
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
