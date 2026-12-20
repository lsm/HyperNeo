import { useSignal } from '@preact/signals';
import { generateUUID } from '@hyperneo/shared';
import {
  isOxapHarness,
  oxapHarness,
  oxapCompactCommand,
} from '@hyperneo/shared/types/oxap-harnesses';
import type {
  MessageDeliveryMode,
  MessageImage,
  ModelInfo,
  ReferenceMention,
  SessionFeatures,
  SessionConfig,
  SessionType,
} from '@hyperneo/shared';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  useCommandAutocomplete,
  useFileAttachments,
  useInputDraft,
  useInterrupt,
  useModal,
  useModelSwitcher,
  isVoiceRecordingSupported,
  useReferenceAutocomplete,
  useVoiceRecorder,
  type RegisterFileDropTarget,
  type VoiceRecording,
} from '../hooks';

import { getMessagesBottomPaddingPx } from '../lib/layout-metrics.ts';
import { connectionManager } from '../lib/connection-manager';
import { removeDeliveredComposerAttachments } from '../lib/composer-attachment-store.ts';
import type { SessionStore } from '../lib/session-store.ts';
import { connectionState, globalSettings, isAgentWorking } from '../lib/state.ts';
import { toast } from '../lib/toast.ts';
import {
  beginInteractiveVoiceSubmit,
  cancelVoiceTranscription,
  endInteractiveVoiceSubmit,
  isAudioIntrinsicVoiceRefusal,
  isVoiceAudioBusy,
  markVoiceAudioBusy,
  pendingVoiceAudioRecords,
  recordingFromEntry,
  refreshPendingVoiceAudio,
  unmarkVoiceAudioBusy,
} from '../lib/voice/voice-audio-outbox.ts';
import {
  deleteVoiceRecord,
  putVoiceRecord,
  type VoiceRecordEntry,
} from '../lib/voice/voice-audio-store.ts';
import { t } from '../lib/i18n/index.ts';
import {
  disconnectAwareVoiceDelay,
  VOICE_DISCONNECTED_HANDOFF,
} from '../lib/voice/voice-reconnect.ts';
import {
  requestVoiceTranscription,
  runVoiceSubmit,
  type VoiceSubmitResult,
} from '../lib/voice/voice-submit-pipeline.ts';
import type { VoiceSubmitMode } from '../lib/voice/voice-submit-routing.ts';
import {
  enqueueTranscript,
  isPermanentAppendRefusal,
  removePendingTranscript,
} from '../lib/voice/voice-transcript-outbox.ts';
import { AttachmentPreview } from './AttachmentPreview.tsx';
import { InputActionsMenu } from './InputActionsMenu.tsx';
import { InputTextarea } from './InputTextarea.tsx';
import { VoiceLiveStream } from '../lib/voice/voice-live-stream.ts';
import { voiceRecorderStore } from '../lib/voice/voice-recorder-store.ts';
import { VoiceWaveform } from './voice/VoiceWaveform.tsx';
import { Spinner } from './ui/Spinner.tsx';
import { PendingVoiceAudioTray } from './voice/PendingVoiceAudioTray.tsx';
import { QueuePreviewTray, type QueuePreviewMessage } from './QueuePreviewTray.tsx';
import { ContentContainer } from './ui/ContentContainer.tsx';
import { isCoarsePointer } from '../neo/useCoarsePointer.ts';

export function replaceActiveAtQuery(content: string, type: string, id: string): string {
  const replacement = `@ref{${type}:${id}} `;
  const match = content.match(/((?:^|\s))@(\S*)$/);
  if (!match) return content;
  const prefix = match[1];
  const matchStart = content.length - match[0].length;
  return content.slice(0, matchStart) + prefix + replacement;
}

const NON_JOINING_BOUNDARY = /[\s\p{P}]/u;
function isNonJoiningBoundary(char: string): boolean {
  return char.length > 0 && NON_JOINING_BOUNDARY.test(char);
}

const CJK = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;
function isCjk(char: string | undefined): boolean {
  return !!char && char.length > 0 && CJK.test(char);
}

const ASCII_QUOTE = /['"`]/;
function suppressLeadingSpace(before: string): boolean {
  if (before.length === 0) return false;
  const last = before.slice(-1);
  if (/\s/.test(last)) return true;
  if (/\p{Ps}|\p{Pi}/u.test(last)) return true;
  if (ASCII_QUOTE.test(last)) {
    const prev = before.slice(-2, -1);
    return prev === '' || /\s/.test(prev);
  }
  return false;
}

const COMPOSER_CHAR_LIMIT = 100000;

const QUEUE_FETCH_LIMIT = 1000;
const QUEUE_EVENT_REFRESH_DEBOUNCE_MS = 300;
const QUEUE_FALLBACK_POLL_MS = 5000;

interface VoicePayloadSnapshot {
  before: string;
  after: string;
  full: string;
  images?: MessageImage[];
  send: MessageInputProps['onSend'];
}

interface VoiceSubmitFollowUp {
  targetSessionId: string;
  mode: VoiceSubmitMode;
  recording: VoiceRecording | null;
  payload: VoicePayloadSnapshot;
  resendOf?: string;
}

function buildTranscriptInsertion(
  before: string,
  after: string,
  transcript: string
): { value: string; fullyInserted: boolean } {
  const needsLeadingSpace =
    before.length > 0 &&
    !suppressLeadingSpace(before) &&
    !/^\s/.test(transcript) &&
    !isCjk(before.slice(-1)) &&
    !isCjk(transcript[0]);
  const needsTrailingSpace =
    after.length > 0 &&
    !isNonJoiningBoundary(after[0]) &&
    !/\s$/.test(transcript) &&
    !isCjk(after[0]) &&
    !isCjk(transcript.slice(-1));
  const inserted = `${needsLeadingSpace ? ' ' : ''}${transcript}${needsTrailingSpace ? ' ' : ''}`;
  const remaining = COMPOSER_CHAR_LIMIT - before.length - after.length;
  const cappedInserted = remaining <= 0 ? '' : inserted.slice(0, remaining);
  return {
    value: before + cappedInserted + after,
    fullyInserted: cappedInserted === inserted,
  };
}

function getPlaceholderForSessionType(sessionType?: SessionType): string {
  switch (sessionType) {
    case 'worker':
    default:
      return 'Ask or make anything...';
  }
}

interface MessageInputProps {
  sessionId: string;
  pendingAttachmentKey?: string;
  sessionType?: SessionType;
  harness?: SessionConfig['harness'];
  imagesSupported?: boolean;
  onSend: (
    content: string,
    images?: MessageImage[],
    deliveryMode?: MessageDeliveryMode
  ) => Promise<void | boolean>;
  disabled?: boolean;
  voiceCaptureDisabled?: boolean;
  onOpenTools?: () => void;
  agentMentionCandidates?: Array<{ id: string; name: string }>;
  placeholder?: string;
  leadingElement?: ComponentChildren;
  leadingPaddingClass?: string;
  onDraftActiveChange?: (hasDraft: boolean) => void;
  isProcessing?: boolean;
  supportsQueueDelivery?: boolean;
  registerDropTarget?: RegisterFileDropTarget;
  coordinatorMode?: boolean;
  coordinatorSwitching?: boolean;
  onCoordinatorModeChange?: (enabled: boolean) => void;
  sandboxEnabled?: boolean;
  sandboxSwitching?: boolean;
  onSandboxModeChange?: (enabled: boolean) => void;
  features?: SessionFeatures;
  store?: SessionStore;
}

export default function MessageInput({
  sessionId,
  pendingAttachmentKey,
  sessionType,
  harness,
  imagesSupported = !isOxapHarness(harness),
  onSend,
  disabled,
  voiceCaptureDisabled = disabled,
  onOpenTools,
  coordinatorMode = false,
  coordinatorSwitching = false,
  onCoordinatorModeChange,
  sandboxEnabled = false,
  sandboxSwitching = false,
  onSandboxModeChange,
  features,
  agentMentionCandidates,
  placeholder: placeholderProp,
  leadingElement,
  leadingPaddingClass,
  onDraftActiveChange,
  isProcessing,
  supportsQueueDelivery = true,
  registerDropTarget,
  store,
}: MessageInputProps) {
  const textOnly = !imagesSupported;
  const isTouchDeviceRef = useRef(
    window.matchMedia('(pointer: coarse)').matches ||
      ('ontouchstart' in window && window.innerWidth < 768)
  );

  const textareaInputRef = useRef<HTMLTextAreaElement>(null);

  const submittingRef = useRef(false);

  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const {
    content,
    setContent,
    clear: clearDraft,
    clearSubmitted,
    holdDraftAdoption,
  } = useInputDraft(sessionId);
  const contentRef = useRef(content);
  contentRef.current = content;
  const pendingModelSwitch = store?.sessionInfo.value?.metadata?.pendingModelSwitch ?? null;
  const {
    currentModel,
    currentModelInfo,
    availableModels,
    switching: modelSwitching,
    loading: modelLoading,
    switchModel,
  } = useModelSwitcher(sessionId, pendingModelSwitch, store?.sessionInfo.value?.config);
  const clientName = isOxapHarness(harness) ? oxapHarness(harness).label : 'This client';
  const modelName =
    currentModelInfo?.name || currentModel || store?.sessionInfo.value?.config.model;
  const explainImageLimit = useCallback(() => {
    const model = modelName ? ` with ${modelName}` : '';
    toast.info(
      `${clientName} cannot attach images${model}. Send text here, or start a chat with OXAP DeepSeek and DeepSeek V4 Flash for images.`
    );
  }, [clientName, modelName]);
  const pendingModelName = pendingModelSwitch
    ? (availableModels.find(
        (m) => m.id === pendingModelSwitch.model && m.provider === pendingModelSwitch.provider
      )?.name ?? pendingModelSwitch.model)
    : null;
  const actionsMenu = useModal();
  const {
    attachments,
    fileInputRef,
    handleFileSelect,
    handleFileDrop,
    handleRemove,
    clear: clearAttachments,
    restoreAfterFailedSend,
    openFilePicker,
    getImagesForSend,
    handlePaste,
  } = useFileAttachments(sessionId, pendingAttachmentKey);
  const { handleInterrupt } = useInterrupt({ sessionId });
  const transcribing = useSignal<{
    id: string;
    mode: VoiceSubmitMode;
    persisted: Promise<void>;
    cancelled: boolean;
    delivering: boolean;
    live: VoiceLiveStream | null;
  } | null>(null);
  const live = useRef<VoiceLiveStream | null>(null);
  const takeLive = useCallback(() => {
    const stream = live.current;
    live.current = null;
    return stream;
  }, []);
  const dropLive = useCallback(() => {
    const stream = takeLive();
    if (!stream) return;
    voiceRecorderStore.offBlocks(stream.push);
    void stream.cancel();
  }, [takeLive]);
  useEffect(() => dropLive, [dropLive]);
  const [resendingVoiceRecordId, setResendingVoiceRecordId] = useState<string | null>(null);
  const voiceRecorder = useVoiceRecorder(sessionId);
  const voiceSettings = globalSettings.value?.voice;
  const voiceEnabled = voiceSettings?.enabled ?? false;
  const voiceConfigured = (() => {
    const ep = voiceSettings?.endpoint?.trim();
    const model = voiceSettings?.model?.trim();
    if (!ep || !model) return false;
    try {
      const url = new URL(ep);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  })();
  const voiceTargetReady = sessionId !== '';
  const voiceControlVisible =
    ((voiceEnabled && voiceConfigured) ||
      voiceRecorder.isRecording ||
      voiceRecorder.isStarting ||
      voiceRecorder.durationLimitHit) &&
    voiceTargetReady;
  const voiceSupported = isVoiceRecordingSupported();
  const showRecordingControls = voiceRecorder.isRecording && !voiceRecorder.isStarting;
  const voiceActive =
    voiceRecorder.isStarting || voiceRecorder.isRecording || voiceRecorder.durationLimitHit;

  useEffect(() => {
    registerDropTarget?.((files) => {
      if (disabled) return;
      if (!textOnly) {
        void handleFileDrop(files);
      } else if (Array.from(files).some((file) => file.type.startsWith('image/'))) {
        explainImageLimit();
      }
    });
    return () => registerDropTarget?.(null);
  }, [disabled, textOnly, explainImageLimit, handleFileDrop, registerDropTarget]);

  useEffect(() => {
    onDraftActiveChange?.(content.trim().length > 0);
  }, [content, onDraftActiveChange]);

  const handleCommandSelect = useCallback(
    (command: string) => {
      setContent('/' + command + ' ');
    },
    [setContent]
  );

  const isOxapCodex = harness === 'oxap-codex';
  const commandAutocomplete = useCommandAutocomplete({
    content,
    onSelect: handleCommandSelect,
    store,
  });

  const handleReferenceSelect = useCallback(
    (reference: ReferenceMention) => {
      const updated = replaceActiveAtQuery(content, reference.type, reference.id);
      if (updated === content) return;
      setContent(updated);
      textareaInputRef.current?.focus();
    },
    [content, setContent]
  );

  const referenceAutocomplete = useReferenceAutocomplete({
    content,
    onSelect: handleReferenceSelect,
    store,
  });

  const [agentMentionQuery, setAgentMentionQuery] = useState<string | null>(null);
  const [agentMentionSelectedIndex, setAgentMentionSelectedIndex] = useState(0);
  const lastCursorRef = useRef(0);
  const lastSelectionEndRef = useRef(0);

  const filteredAgentMentionCandidates = useMemo(() => {
    if (agentMentionQuery === null || !agentMentionCandidates) return [];
    return agentMentionCandidates.filter((a) =>
      a.name.toLowerCase().startsWith(agentMentionQuery.toLowerCase())
    );
  }, [agentMentionCandidates, agentMentionQuery]);

  const showAgentMentionAutocomplete =
    agentMentionQuery !== null && filteredAgentMentionCandidates.length > 0;

  const handleSelect = useCallback(() => {
    const textarea = textareaInputRef.current;
    if (!textarea) return;
    lastCursorRef.current = textarea.selectionStart ?? textarea.value.length;
    lastSelectionEndRef.current = textarea.selectionEnd ?? lastCursorRef.current;
  }, []);

  const handleContentChange = useCallback(
    (value: string) => {
      if (submittingRef.current) return;

      const cursor = textareaInputRef.current?.selectionStart ?? value.length;
      lastCursorRef.current = cursor;
      lastSelectionEndRef.current = textareaInputRef.current?.selectionEnd ?? cursor;
      setContent(value);

      if (agentMentionCandidates && agentMentionCandidates.length > 0) {
        const textBeforeCursor = value.slice(0, cursor);
        const match = textBeforeCursor.match(/@(\w*)$/);
        if (match) {
          setAgentMentionQuery(match[1]);
          setAgentMentionSelectedIndex(0);
        } else {
          setAgentMentionQuery(null);
        }
      }
    },
    [setContent, agentMentionCandidates]
  );

  const handleAgentMentionSelect = useCallback(
    (name: string) => {
      const cursor = textareaInputRef.current?.selectionStart ?? lastCursorRef.current;
      const textBeforeCursor = content.slice(0, cursor);
      const textAfterCursor = content.slice(cursor);
      const match = textBeforeCursor.match(/@(\w*)$/);
      if (!match) return;
      const start = cursor - match[0].length;
      const newValue = content.slice(0, start) + '@' + name + ' ' + textAfterCursor;
      setContent(newValue);
      setAgentMentionQuery(null);
      setAgentMentionSelectedIndex(0);
      setTimeout(() => {
        if (textareaInputRef.current) {
          const newCursor = start + name.length + 2;
          textareaInputRef.current.focus();
          textareaInputRef.current.setSelectionRange(newCursor, newCursor);
        }
      }, 0);
    },
    [content, setContent]
  );

  const handleAgentMentionClose = useCallback(() => {
    setAgentMentionQuery(null);
    setAgentMentionSelectedIndex(0);
  }, []);

  const insertTranscript = useCallback(
    (transcript: string): boolean => {
      const currentContent = textareaInputRef.current?.value ?? contentRef.current;
      const selectionStart = textareaInputRef.current?.selectionStart ?? lastCursorRef.current;
      const selectionEnd =
        textareaInputRef.current?.selectionEnd ??
        Math.max(selectionStart, lastSelectionEndRef.current);
      const before = currentContent.slice(0, selectionStart);
      const after = currentContent.slice(selectionEnd);
      const { value: nextValue, fullyInserted } = buildTranscriptInsertion(
        before,
        after,
        transcript
      );
      if (!fullyInserted) return false;
      setContent(nextValue);
      const nextCursor = selectionStart + (nextValue.length - before.length - after.length);
      lastCursorRef.current = nextCursor;
      lastSelectionEndRef.current = nextCursor;
      setTimeout(() => {
        const textarea = textareaInputRef.current;
        if (!textarea) return;
        if (!isCoarsePointer()) textarea.focus();
        textarea.setSelectionRange(nextCursor, nextCursor);
      }, 0);
      return true;
    },
    [setContent]
  );

  const wasVoiceActiveRef = useRef(false);
  useLayoutEffect(() => {
    const textarea = textareaInputRef.current;
    if (wasVoiceActiveRef.current && !voiceActive && textarea) {
      textarea.setSelectionRange(lastCursorRef.current, lastSelectionEndRef.current);
    }
    wasVoiceActiveRef.current = voiceActive;
  }, [voiceActive]);

  const startRecording = useCallback(async () => {
    if (!voiceSupported) {
      toast.error('Voice input requires HTTPS or localhost browser access');
      return;
    }
    if (transcribing.peek() || resendingVoiceRecordId !== null) return;
    if (!voiceRecorder.isRecording && !voiceRecorder.durationLimitHit) {
      recordingSessionRef.current = sessionId;
      const textarea = textareaInputRef.current;
      if (textarea) {
        lastCursorRef.current = textarea.selectionStart ?? textarea.value.length;
        lastSelectionEndRef.current = textarea.selectionEnd ?? lastCursorRef.current;
      }
      const stream = new VoiceLiveStream();
      if (voiceRecorderStore.onBlocks(stream.push)) live.current = stream;
      try {
        await voiceRecorder.start({
          start: lastCursorRef.current,
          end: lastSelectionEndRef.current,
        });
      } catch (error) {
        if (live.current === stream) dropLive();
        toast.error(error instanceof Error ? error.message : 'Voice input failed to start');
      }
    }
  }, [voiceRecorder, voiceSupported, sessionId, transcribing, resendingVoiceRecordId, dropLive]);

  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const recordingSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      (voiceRecorder.isRecording || voiceRecorder.durationLimitHit) &&
      voiceRecorder.recordingSessionId
    ) {
      recordingSessionRef.current = voiceRecorder.recordingSessionId;
      const cursor = voiceRecorder.recordingCursor;
      if (cursor) {
        lastCursorRef.current = cursor.start;
        lastSelectionEndRef.current = cursor.end;
      }
    }
  });

  const deliverVoiceTranscript = useCallback(
    async (
      targetSessionId: string,
      transcript: string,
      mode: 'stay' | 'send' | 'queue',
      payload: {
        before: string;
        after: string;
        full: string;
        images?: MessageImage[];
        send: MessageInputProps['onSend'];
      }
    ): Promise<{ ok: boolean; message: string; durable?: boolean; outboxId: string }> => {
      const outboxId = generateUUID();
      const stageToDraft = async () => {
        const hub = connectionManager.getHubIfConnected();
        if (!hub) throw new Error('Not connected');
        await hub.request('session.appendVoiceDraft', {
          sessionId: targetSessionId,
          text: transcript,
          dedupId: outboxId,
        });
      };
      const stageFallback = async (
        message: string
      ): Promise<{ ok: boolean; message: string; durable?: boolean; outboxId: string }> => {
        try {
          await stageToDraft();
          return { ok: true, message, durable: true, outboxId };
        } catch (error) {
          if (!isPermanentAppendRefusal(error)) {
            const durable = enqueueTranscript(targetSessionId, transcript, outboxId);
            return {
              ok: true,
              durable,
              outboxId,
              message: durable
                ? 'Voice transcript saved — will be delivered when reconnected'
                : 'Voice transcript kept in this tab — reconnect before closing it',
            };
          }
          return { ok: false, message: '', outboxId };
        }
      };
      if (mode === 'stay') {
        return stageFallback('Voice transcript saved to the session draft');
      }
      const { value: content, fullyInserted } = buildTranscriptInsertion(
        payload.before,
        payload.after,
        transcript
      );
      if (!fullyInserted) {
        return stageFallback(
          'Composer draft is full — voice transcript saved to the session draft'
        );
      }
      const command = isOxapCodex && oxapCompactCommand(content, !!payload.images?.length);
      if (command && !command.accepted) {
        if (
          mountedRef.current &&
          sessionIdRef.current === targetSessionId &&
          insertTranscript(transcript)
        ) {
          return { ok: true, message: command.reason, outboxId };
        }
        return stageFallback(command.reason);
      }
      const deliveryMode: MessageDeliveryMode = mode === 'queue' ? 'defer' : 'immediate';
      let sent: void | boolean;
      try {
        sent = await payload.send(content.trim(), payload.images, deliveryMode);
      } catch {
        return stageFallback('Voice send failed — transcript saved to the session draft');
      }
      if (sent === false) {
        return stageFallback('Voice send failed — transcript saved to the session draft');
      }
      if (payload.images && payload.images.length > 0) {
        removeDeliveredComposerAttachments(targetSessionId, payload.images);
      }
      await clearSubmitted(targetSessionId, payload.full);
      return {
        ok: true,
        durable: true,
        outboxId,
        message:
          mode === 'queue' ? 'Voice transcript queued for the next turn' : 'Voice transcript sent',
      };
    },
    [clearSubmitted, insertTranscript, isOxapCodex]
  );

  const interpretVoiceSubmit = useCallback(
    async (result: VoiceSubmitResult, followUp: VoiceSubmitFollowUp): Promise<void> => {
      const saveForResend = async (recordId: string): Promise<boolean> => {
        if (!followUp.recording) return false;
        return putVoiceRecord({
          id: recordId,
          sessionId: followUp.targetSessionId,
          audioBase64: followUp.recording.audioBase64,
          mimeType: followUp.recording.mimeType,
          hitDurationLimit: followUp.recording.hitDurationLimit,
          peakLevel: followUp.recording.peakLevel,
          createdAt: Date.now(),
        });
      };
      if (result.kind === 'silent-recording') {
        if (followUp.resendOf === undefined) {
          const saved = await saveForResend(generateUUID());
          toast.error(
            saved
              ? 'No microphone signal detected — recording saved for resend'
              : 'No microphone signal detected — check your mic or input device'
          );
        }
        return;
      }
      if (result.kind === 'transcribe-failed') {
        toast.error(result.message);
        if (result.dequeued && isAudioIntrinsicVoiceRefusal(result.message)) {
          await deleteVoiceRecord(result.recordId);
        } else if (result.persisted || followUp.resendOf !== undefined) {
          toast.info('Voice recording saved for resend');
        }
        return;
      }
      const outcome = result.outcome;
      if (outcome.kind === 'insert' && !outcome.autoSend) {
        const fullyInserted = insertTranscript(outcome.transcript);
        if (!fullyInserted) {
          toast.info('Composer draft is full — recording kept for resend');
          return;
        }
        await deleteVoiceRecord(result.recordId);
        return;
      }
      if (outcome.kind === 'deliver-unmounted' || outcome.kind === 'insert') {
        const delivered = await deliverVoiceTranscript(
          followUp.targetSessionId,
          outcome.transcript,
          followUp.mode,
          followUp.payload
        );
        if (delivered.ok) {
          toast.info(delivered.message);
          if (delivered.durable !== false) {
            await deleteVoiceRecord(result.recordId);
          } else if (result.persisted || followUp.resendOf !== undefined) {
            removePendingTranscript(delivered.outboxId);
          }
        } else if (result.persisted || followUp.resendOf !== undefined) {
          toast.error('Voice transcript could not be delivered — recording saved for resend');
        } else {
          toast.error(delivered.message || 'Voice transcript could not be delivered — it was lost');
        }
        return;
      }
      if (outcome.kind === 'discard-with-reason') {
        if (sessionIdRef.current !== followUp.targetSessionId) {
          if (outcome.reason) {
            toast.info(
              result.persisted
                ? 'Recording target changed — recording saved for resend'
                : 'Recording target changed — transcript discarded'
            );
          }
        } else {
          if (outcome.reason) toast.info(outcome.reason);
          await deleteVoiceRecord(result.recordId);
        }
        return;
      }
      toast.info(outcome.reason);
    },
    [insertTranscript, deliverVoiceTranscript]
  );

  const captureVoicePayload = useCallback((): VoicePayloadSnapshot => {
    const snapshotContent = textareaInputRef.current?.value ?? contentRef.current;
    const snapshotStart = textareaInputRef.current?.selectionStart ?? lastCursorRef.current;
    const snapshotEnd =
      textareaInputRef.current?.selectionEnd ??
      Math.max(snapshotStart, lastSelectionEndRef.current);
    return {
      before: snapshotContent.slice(0, snapshotStart),
      after: snapshotContent.slice(snapshotEnd),
      full: snapshotContent,
      images: getImagesForSend(),
      send: onSend,
    };
  }, [getImagesForSend, onSend]);

  const stopAndTranscribe = useCallback(
    async (mode: VoiceSubmitMode = 'stay') => {
      if (!voiceRecorder.isRecording && !voiceRecorder.durationLimitHit) return;
      if (transcribing.peek() || resendingVoiceRecordId !== null) return;
      const targetSessionId = recordingSessionRef.current ?? sessionId;
      recordingSessionRef.current = null;
      const payload = captureVoicePayload();
      const recordId = generateUUID();
      let persisted: () => void = () => {};
      const task = {
        id: recordId,
        mode,
        cancelled: false,
        delivering: false,
        live: takeLive(),
        persisted: new Promise<void>((resolve) => {
          persisted = resolve;
        }),
      };
      transcribing.value = task;
      markVoiceAudioBusy(recordId);
      beginInteractiveVoiceSubmit();
      try {
        const stoppedRecording = await voiceRecorder.stop().catch((error: unknown) => {
          void task.live?.cancel();
          throw error;
        });
        if (task.live) voiceRecorderStore.offBlocks(task.live.push);
        if (stoppedRecording.hitDurationLimit) {
          toast.info('Voice recording stopped at 4 minutes — transcribing…');
        }
        const result = await runVoiceSubmit(
          { sessionId: targetSessionId, mode },
          {
            stopRecording: async () => stoppedRecording,
            putRecord: async (record) => {
              try {
                return await putVoiceRecord(record);
              } finally {
                persisted();
              }
            },
            deleteRecord: async () => true,
            generateId: () => recordId,
            transcribe: async (recording) => {
              if (task.cancelled) return { text: '' };
              try {
                const streamed = await task.live?.finish();
                if (task.cancelled) return { text: '' };
                const result = streamed ?? (await requestVoiceTranscription(recording, recordId));
                return task.cancelled ? { text: '' } : result;
              } catch (error) {
                if (task.cancelled) return { text: '' };
                throw error;
              }
            },
            delay: disconnectAwareVoiceDelay,
            isMounted: () => mountedRef.current,
            currentSessionId: () => sessionIdRef.current,
          }
        );
        if (task.cancelled) return;
        task.delivering = true;
        transcribing.value = { ...task };
        await interpretVoiceSubmit(result, {
          targetSessionId,
          mode,
          recording: stoppedRecording,
          payload,
        });
      } catch (error) {
        if (task.cancelled) return;
        if (error instanceof Error && error.message === VOICE_DISCONNECTED_HANDOFF) {
          toast.info(
            'Voice recording saved — transcript will be restored to the draft when reconnected'
          );
        } else {
          toast.error(error instanceof Error ? error.message : 'Voice transcription failed');
        }
      } finally {
        persisted();
        if (!task.cancelled) {
          endInteractiveVoiceSubmit();
          unmarkVoiceAudioBusy(recordId);
          if (transcribing.peek()?.id === recordId) transcribing.value = null;
        }
        void refreshPendingVoiceAudio();
      }
    },
    [
      captureVoicePayload,
      interpretVoiceSubmit,
      voiceRecorder,
      sessionId,
      transcribing,
      resendingVoiceRecordId,
      takeLive,
    ]
  );

  const cancelTranscription = useCallback(async () => {
    const task = transcribing.peek();
    if (!task || task.cancelled || task.delivering) return;
    task.cancelled = true;
    void task.live?.cancel();
    try {
      await task.persisted;
      const failure = await cancelVoiceTranscription(task.id);
      if (failure && mountedRef.current) toast.error(failure);
    } finally {
      if (transcribing.peek() === task) transcribing.value = null;
      endInteractiveVoiceSubmit();
      unmarkVoiceAudioBusy(task.id);
      void refreshPendingVoiceAudio();
    }
  }, [transcribing]);

  const cancelRecording = useCallback(() => {
    recordingSessionRef.current = null;
    dropLive();
    void voiceRecorder.cancel();
  }, [voiceRecorder, dropLive]);

  const handleVoiceClick = useCallback(() => {
    void startRecording();
  }, [startRecording]);

  const stopAndTranscribeRef = useRef(stopAndTranscribe);
  stopAndTranscribeRef.current = stopAndTranscribe;
  const limitHandledRef = useRef(false);
  useEffect(() => {
    if (voiceRecorder.durationLimitHit && !limitHandledRef.current) {
      limitHandledRef.current = true;
      void stopAndTranscribeRef.current();
    } else if (!voiceRecorder.durationLimitHit) {
      limitHandledRef.current = false;
    }
  }, [voiceRecorder.durationLimitHit]);

  const pendingVoiceEntries = pendingVoiceAudioRecords.value.filter(
    (entry) => entry.sessionId === sessionId
  );

  useEffect(() => {
    void refreshPendingVoiceAudio();
  }, []);

  const handleVoiceAudioResend = useCallback(
    async (entry: VoiceRecordEntry) => {
      if (resendingVoiceRecordId !== null || voiceActive || transcribing.peek()) return;
      if (isVoiceAudioBusy(entry.id)) return;
      const payload = captureVoicePayload();
      const recording = recordingFromEntry(entry);
      setResendingVoiceRecordId(entry.id);
      markVoiceAudioBusy(entry.id);
      beginInteractiveVoiceSubmit();
      try {
        const result = await runVoiceSubmit(
          { sessionId: entry.sessionId, retrySilent: true },
          {
            stopRecording: async () => recording,
            putRecord: async () => true,
            deleteRecord: async () => true,
            generateId: () => entry.id,
            transcribe: (recording) => requestVoiceTranscription(recording, entry.id),
            delay: disconnectAwareVoiceDelay,
            isMounted: () => mountedRef.current,
            currentSessionId: () => sessionIdRef.current,
          }
        );
        await interpretVoiceSubmit(result, {
          targetSessionId: entry.sessionId,
          mode: 'stay',
          recording,
          payload,
          resendOf: entry.id,
        });
      } catch (error) {
        if (error instanceof Error && error.message === VOICE_DISCONNECTED_HANDOFF) {
          toast.info(
            'Voice recording kept — transcript will be restored to the draft when reconnected'
          );
        } else {
          toast.error(error instanceof Error ? error.message : 'Voice resend failed');
        }
      } finally {
        endInteractiveVoiceSubmit();
        unmarkVoiceAudioBusy(entry.id);
        setResendingVoiceRecordId(null);
        void refreshPendingVoiceAudio();
      }
    },
    [captureVoicePayload, interpretVoiceSubmit, resendingVoiceRecordId, voiceActive, transcribing]
  );

  const handleVoiceAudioDelete = useCallback(async (entry: VoiceRecordEntry) => {
    if (isVoiceAudioBusy(entry.id)) return;
    await deleteVoiceRecord(entry.id);
    await refreshPendingVoiceAudio();
  }, []);

  const agentWorking = isProcessing ?? isAgentWorking.value;
  const queueOnly = agentWorking && isOxapCodex && !!oxapCompactCommand(content, false);
  const [queuedForNextTurn, setQueuedForNextTurn] = useState<QueuePreviewMessage[]>([]);
  const [queuedNextTurnTotal, setQueuedNextTurnTotal] = useState<number | undefined>();

  const syncMessagesContainerPadding = useCallback(() => {
    const scroller = document.querySelector<HTMLElement>('[data-messages-container]');
    const footer = document.querySelector<HTMLElement>('.chat-footer');
    if (!scroller || !footer) return;

    const footerHeightPx = Math.max(footer.getBoundingClientRect().height, footer.scrollHeight);
    const nextPaddingPx = getMessagesBottomPaddingPx(footerHeightPx);
    const nextPaddingValue = `${nextPaddingPx}px`;
    const currentPaddingVar = scroller.style.getPropertyValue('--messages-bottom-padding').trim();
    if (currentPaddingVar !== nextPaddingValue) {
      scroller.style.setProperty('--messages-bottom-padding', nextPaddingValue);
    }
  }, []);

  const extractOutgoingMessage = useCallback(() => {
    const messageContent = content.trim();
    if (!messageContent) {
      return null;
    }
    return {
      content: messageContent,
      images: getImagesForSend(),
    };
  }, [content, getImagesForSend]);

  const queueRefreshSeqRef = useRef(0);
  const queueRefreshAppliedSeqRef = useRef(0);

  const refreshQueuedMessages = useCallback(async () => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) {
      return;
    }

    const targetSessionId = sessionId;
    const refreshSeq = queueRefreshSeqRef.current + 1;
    queueRefreshSeqRef.current = refreshSeq;
    try {
      const deferredResponse = (await hub.request('session.messages.byStatus', {
        sessionId: targetSessionId,
        status: 'deferred',
        limit: QUEUE_FETCH_LIMIT,
      })) as { messages?: QueuePreviewMessage[]; total?: number };
      if (sessionIdRef.current !== targetSessionId) {
        return;
      }
      if (refreshSeq <= queueRefreshAppliedSeqRef.current) {
        return;
      }
      queueRefreshAppliedSeqRef.current = refreshSeq;
      setQueuedForNextTurn(deferredResponse.messages ?? []);
      setQueuedNextTurnTotal(deferredResponse.total);
    } catch {}
  }, [sessionId]);

  const handleRemoveQueuedMessage = useCallback(
    async (queued: QueuePreviewMessage) => {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) {
        return;
      }

      setQueuedForNextTurn((messages) =>
        messages.filter((message) => message.dbId !== queued.dbId)
      );

      try {
        await hub.request('session.messages.removePending', {
          sessionId,
          messageDbId: queued.dbId,
        });
      } finally {
        await refreshQueuedMessages();
      }
    },
    [refreshQueuedMessages, sessionId]
  );

  const handleCancelPendingModel = useCallback(async () => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) return;
    try {
      await hub.request('session.model.cancelPending', { sessionId });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [sessionId]);

  const handlePromoteQueuedMessage = useCallback(
    async (queued: QueuePreviewMessage) => {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) {
        return;
      }

      setQueuedForNextTurn((messages) =>
        messages.filter((message) => message.dbId !== queued.dbId)
      );

      try {
        await hub.request('session.messages.promotePending', {
          sessionId,
          messageDbId: queued.dbId,
        });
      } finally {
        await refreshQueuedMessages();
      }
    },
    [refreshQueuedMessages, sessionId]
  );

  useLayoutEffect(() => {
    syncMessagesContainerPadding();
  }, [syncMessagesContainerPadding]);

  useEffect(() => {
    syncMessagesContainerPadding();
  }, [
    syncMessagesContainerPadding,
    attachments.length,
    queuedForNextTurn.length,
    pendingVoiceEntries.length,
  ]);

  useEffect(() => {
    void refreshQueuedMessages();
  }, [refreshQueuedMessages]);

  useEffect(() => {
    setQueuedForNextTurn([]);
    setQueuedNextTurnTotal(undefined);
  }, [sessionId]);

  useEffect(() => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) {
      return;
    }
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = hub.onEvent<{ sessionId?: string }>('messages.statusChanged', (payload) => {
      if (payload?.sessionId !== sessionId) {
        return;
      }
      if (refreshTimer) {
        clearTimeout(refreshTimer);
      }
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshQueuedMessages();
      }, QUEUE_EVENT_REFRESH_DEBOUNCE_MS);
    });
    void refreshQueuedMessages();
    return () => {
      unsubscribe();
      if (refreshTimer) {
        clearTimeout(refreshTimer);
      }
    };
  }, [sessionId, refreshQueuedMessages, connectionState.value]);

  useEffect(() => {
    if (!agentWorking && queuedForNextTurn.length === 0) return;
    const timer = setInterval(() => {
      if (document.hidden) {
        return;
      }
      void refreshQueuedMessages();
    }, QUEUE_FALLBACK_POLL_MS);
    return () => clearInterval(timer);
  }, [agentWorking, queuedForNextTurn.length, refreshQueuedMessages]);

  const handleTextareaHeightChange = useCallback(
    (_heightPx: number) => {
      syncMessagesContainerPadding();
    },
    [syncMessagesContainerPadding]
  );

  const handleSubmit = useCallback(
    async (deliveryMode: MessageDeliveryMode = 'immediate') => {
      if (
        disabled ||
        (textOnly && attachments.length > 0) ||
        (transcribing.peek()?.mode ?? 'stay') !== 'stay'
      ) {
        return;
      }
      if (voiceRecorder.isRecording || voiceRecorder.isStarting || voiceRecorder.durationLimitHit) {
        return;
      }
      const outgoing = extractOutgoingMessage();
      if (!outgoing) return;

      const savedContent = outgoing.content;
      const command = isOxapCodex && oxapCompactCommand(savedContent, !!outgoing.images?.length);
      if (command && !command.accepted) {
        toast.info(command.reason);
        return;
      }
      const savedAttachments = attachments;
      const effectiveDelivery = queueOnly ? 'defer' : deliveryMode;

      submittingRef.current = true;

      await holdDraftAdoption(async () => {
        clearDraft();
        clearAttachments();

        if (textareaInputRef.current) {
          textareaInputRef.current.value = '';
        }

        try {
          const result = await onSend(savedContent, outgoing.images, effectiveDelivery);

          if (result === false) {
            setContent(savedContent);
            if (savedAttachments.length > 0) {
              restoreAfterFailedSend(savedAttachments);
            }
            return;
          }

          if (agentWorking || effectiveDelivery === 'defer' || queuedForNextTurn.length > 0) {
            await refreshQueuedMessages();
          }
        } finally {
          submittingRef.current = false;
        }
      });
    },
    [
      disabled,
      textOnly,
      isOxapCodex,
      queueOnly,
      extractOutgoingMessage,
      attachments,
      clearDraft,
      clearAttachments,
      restoreAfterFailedSend,
      setContent,
      onSend,
      holdDraftAdoption,
      agentWorking,
      queuedForNextTurn.length,
      refreshQueuedMessages,
      transcribing,
      voiceRecorder.isRecording,
      voiceRecorder.isStarting,
      voiceRecorder.durationLimitHit,
    ]
  );

  const refHandleKeyDown = referenceAutocomplete.handleKeyDown;
  const cmdHandleKeyDown = commandAutocomplete.handleKeyDown;

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (showAgentMentionAutocomplete) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setAgentMentionSelectedIndex((i) =>
            Math.min(i + 1, filteredAgentMentionCandidates.length - 1)
          );
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setAgentMentionSelectedIndex((i) => Math.max(i - 1, 0));
          return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          const candidate = filteredAgentMentionCandidates[agentMentionSelectedIndex];
          if (candidate) {
            handleAgentMentionSelect(candidate.name);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          handleAgentMentionClose();
          return;
        }
      }

      if (refHandleKeyDown(e)) {
        return;
      }

      if (cmdHandleKeyDown(e)) {
        return;
      }

      if (e.key === 'Tab' && !e.shiftKey && agentWorking && supportsQueueDelivery) {
        e.preventDefault();
        void handleSubmit('defer');
        return;
      }

      if (e.key === 'Enter') {
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          void handleSubmit('immediate');
          return;
        }

        if (!isTouchDeviceRef.current && !e.shiftKey) {
          e.preventDefault();
          void handleSubmit('immediate');
        }
      }
    },
    [
      refHandleKeyDown,
      cmdHandleKeyDown,
      handleSubmit,
      agentWorking,
      supportsQueueDelivery,
      showAgentMentionAutocomplete,
      filteredAgentMentionCandidates,
      agentMentionSelectedIndex,
      handleAgentMentionSelect,
      handleAgentMentionClose,
    ]
  );

  const handleModelSwitch = useCallback(
    async (model: ModelInfo) => {
      await switchModel(model);
      actionsMenu.close();
    },
    [switchModel, actionsMenu]
  );

  return (
    <ContentContainer className="pb-2">
      <div class="relative">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit('immediate');
          }}
        >
          {attachments.length > 0 && (
            <div class="mb-3">
              <AttachmentPreview attachments={attachments} onRemove={handleRemove} />
            </div>
          )}

          {(queuedForNextTurn.length > 0 || pendingModelName) && !disabled && (
            <QueuePreviewTray
              pendingModel={pendingModelName}
              onCancelPendingModel={() => {
                void handleCancelPendingModel();
              }}
              nextTurnMessages={
                isOxapCodex
                  ? queuedForNextTurn.map((queued) => ({
                      ...queued,
                      queueOnly: !agentWorking || !!oxapCompactCommand(queued.text, false),
                    }))
                  : queuedForNextTurn
              }
              nextTurnTotal={queuedNextTurnTotal}
              className="mb-2 sm:ml-[58px]"
              onPromoteMessage={handlePromoteQueuedMessage}
              onRemoveMessage={(queued) => {
                void handleRemoveQueuedMessage(queued);
              }}
            />
          )}

          {pendingVoiceEntries.length > 0 && !disabled && (
            <PendingVoiceAudioTray
              records={pendingVoiceEntries}
              resendingId={resendingVoiceRecordId}
              isBusy={(id) => voiceActive || !!transcribing.value || isVoiceAudioBusy(id)}
              className="mb-2 sm:ml-[58px]"
              onResend={(entry) => {
                void handleVoiceAudioResend(entry);
              }}
              onDelete={(entry) => {
                void handleVoiceAudioDelete(entry);
              }}
            />
          )}

          <div class="flex items-end gap-3">
            {transcribing.value && !voiceActive ? (
              <div class="flex min-w-0 items-center gap-2 text-sm text-fg-muted">
                <button
                  type="button"
                  class="grid h-9 w-9 shrink-0 place-items-center rounded-full hover:text-fg disabled:opacity-40"
                  disabled={transcribing.value.delivering}
                  aria-label="Cancel transcription"
                  onClick={() => {
                    void cancelTranscription();
                  }}
                >
                  ×
                </button>
                <Spinner className="shrink-0 motion-reduce:animate-none" />
                <span role="status" data-testid="voice-transcribing" class="min-w-0 truncate">
                  {t('composer.transcribing')}
                </span>
              </div>
            ) : (
              <InputActionsMenu
                isOpen={actionsMenu.isOpen}
                onToggle={actionsMenu.toggle}
                onClose={actionsMenu.close}
                currentModel={currentModel}
                currentModelInfo={currentModelInfo}
                availableModels={availableModels}
                modelSwitching={modelSwitching}
                modelLoading={modelLoading}
                onModelSwitch={handleModelSwitch}
                onOpenTools={() => onOpenTools?.()}
                onAttachFile={textOnly ? explainImageLimit : openFilePicker}
                showTools={!isOxapHarness(harness)}
                coordinatorMode={coordinatorMode}
                coordinatorSwitching={coordinatorSwitching}
                onCoordinatorModeChange={onCoordinatorModeChange}
                sandboxEnabled={sandboxEnabled}
                sandboxSwitching={sandboxSwitching}
                onSandboxModeChange={onSandboxModeChange}
                features={features}
                disabled={disabled}
              />
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              onChange={textOnly ? undefined : handleFileSelect}
              class="hidden"
            />

            <InputTextarea
              content={content}
              onContentChange={handleContentChange}
              onSelect={handleSelect}
              onKeyDown={handleKeyDown}
              onSubmit={queueOnly ? undefined : () => void handleSubmit('immediate')}
              disabled={disabled || voiceRecorder.isStarting}
              submitDisabled={(transcribing.value?.mode ?? 'stay') !== 'stay'}
              placeholder={placeholderProp ?? getPlaceholderForSessionType(sessionType)}
              showAgentMentionAutocomplete={showAgentMentionAutocomplete}
              agentMentionCandidates={filteredAgentMentionCandidates}
              selectedAgentMentionIndex={agentMentionSelectedIndex}
              onAgentMentionSelect={handleAgentMentionSelect}
              onAgentMentionClose={handleAgentMentionClose}
              showCommandAutocomplete={
                !showAgentMentionAutocomplete &&
                commandAutocomplete.showAutocomplete &&
                !referenceAutocomplete.showAutocomplete
              }
              filteredCommands={commandAutocomplete.filteredCommands}
              selectedCommandIndex={commandAutocomplete.selectedIndex}
              onCommandSelect={commandAutocomplete.handleSelect}
              onCommandClose={commandAutocomplete.close}
              showReferenceAutocomplete={
                !showAgentMentionAutocomplete && referenceAutocomplete.showAutocomplete
              }
              referenceResults={referenceAutocomplete.results}
              selectedReferenceIndex={referenceAutocomplete.selectedIndex}
              onReferenceSelect={referenceAutocomplete.handleSelect}
              onReferenceClose={referenceAutocomplete.close}
              isAgentWorking={agentWorking}
              onQueue={
                supportsQueueDelivery
                  ? () => {
                      void handleSubmit('defer');
                    }
                  : undefined
              }
              onStop={handleInterrupt}
              onPaste={
                disabled
                  ? undefined
                  : textOnly
                    ? (e) => {
                        const files = e.clipboardData?.files;
                        if (!files?.length) return;
                        e.preventDefault();
                        if (Array.from(files).some((file) => file.type.startsWith('image/'))) {
                          explainImageLimit();
                        }
                      }
                    : handlePaste
              }
              textareaRef={textareaInputRef}
              transparent={true}
              recordingCursor={
                voiceActive
                  ? (voiceRecorder.recordingCursor ?? {
                      start: lastCursorRef.current,
                      end: lastSelectionEndRef.current,
                    })
                  : undefined
              }
              recordingFinalText={
                voiceRecorder.isRecording ? live.current?.finalText?.value : undefined
              }
              recordingInterim={
                voiceRecorder.isRecording ? (live.current?.text.value ?? '') : undefined
              }
              recordingBody={
                showRecordingControls ? (
                  <VoiceWaveform
                    getLevel={voiceRecorder.getLevel}
                    onCancel={cancelRecording}
                    startedAt={voiceRecorder.recordingStartedAt}
                  />
                ) : undefined
              }
              voiceControl={
                showRecordingControls ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        void stopAndTranscribe();
                      }}
                      aria-label="Stop recording and transcribe"
                      title="Stop recording and transcribe"
                      class="grid h-9 w-9 place-items-center rounded-full bg-danger shadow-[0_2px_10px_rgba(239,68,68,0.4)] hover:bg-danger disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="#fff">
                        <rect x="6" y="6" width="12" height="12" rx="2" />
                      </svg>
                    </button>
                    {agentWorking ? (
                      <>
                        {supportsQueueDelivery && (
                          <button
                            type="button"
                            onClick={() => {
                              void stopAndTranscribe('queue');
                            }}
                            aria-label="Stop, transcribe and queue"
                            title="Stop, transcribe and queue for next turn"
                            class="grid h-9 w-9 place-items-center rounded-full border border-blue-400/30 bg-accent/10 text-accent-soft hover:bg-accent/20 hover:text-accent-soft active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <svg
                              class="h-4 w-4"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              stroke-width={2.3}
                            >
                              <path
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                d="M4 7h11a4 4 0 010 8H7m0 0l3-3m-3 3l3 3"
                              />
                            </svg>
                          </button>
                        )}
                        {!queueOnly && (
                          <button
                            type="button"
                            onClick={() => {
                              void stopAndTranscribe('send');
                            }}
                            aria-label="Stop, transcribe and steer"
                            title="Stop, transcribe and steer the current turn"
                            class="grid h-9 w-9 place-items-center rounded-full bg-warning text-on-warning hover:bg-warning active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <svg
                              class="h-4.5 w-4.5"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              stroke-width={2.5}
                            >
                              <path
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                d="M5 10l7-7m0 0l7 7m-7-7v18"
                              />
                            </svg>
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          void stopAndTranscribe('send');
                        }}
                        aria-label="Stop, transcribe and send"
                        title="Stop, transcribe and send"
                        class="grid h-9 w-9 place-items-center rounded-full bg-accent text-accent-fg hover:bg-accent-hover active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <svg
                          class="h-4.5 w-4.5"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width={2.5}
                        >
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            d="M5 10l7-7m0 0l7 7m-7-7v18"
                          />
                        </svg>
                      </button>
                    )}
                  </>
                ) : (transcribing.value || resendingVoiceRecordId !== null) && !voiceActive ? (
                  <button
                    type="button"
                    disabled
                    aria-label="Transcribing"
                    title="Transcribing — you can record again when it finishes"
                    class="grid h-9 w-9 place-items-center rounded-full bg-fill-strong/70 text-fg-soft opacity-35"
                  >
                    <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor">
                      <rect x="6" y="6" width="12" height="12" rx="2" />
                    </svg>
                  </button>
                ) : voiceControlVisible ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (voiceRecorder.isStarting) cancelRecording();
                      else void handleVoiceClick();
                    }}
                    disabled={!voiceRecorder.isStarting && voiceCaptureDisabled}
                    title={
                      voiceRecorder.isStarting
                        ? 'Cancel microphone startup'
                        : voiceSupported
                          ? 'Start voice input'
                          : 'Voice input requires HTTPS or localhost'
                    }
                    aria-label={
                      voiceRecorder.isStarting ? 'Cancel microphone startup' : 'Start voice input'
                    }
                    aria-busy={voiceRecorder.isStarting}
                    class="w-9 h-9 rounded-full flex items-center justify-center transition-all duration-200 bg-fill-strong/70 text-fg-soft hover:bg-line-strong hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {voiceRecorder.isStarting ? (
                      <span
                        aria-hidden="true"
                        class="w-4 h-4 rounded-full border-2 border-current border-t-transparent animate-spin motion-reduce:animate-none"
                      />
                    ) : (
                      <svg class="w-4.5 h-4.5" viewBox="0 0 24 24" fill="currentColor">
                        <path d="M12 14a3 3 0 003-3V6a3 3 0 10-6 0v5a3 3 0 003 3z" />
                        <path d="M17.3 11a.8.8 0 00-1.6 0 3.7 3.7 0 11-7.4 0 .8.8 0 00-1.6 0 5.3 5.3 0 004.5 5.24V19H9a.8.8 0 000 1.6h6a.8.8 0 000-1.6h-2.2v-2.76A5.3 5.3 0 0017.3 11z" />
                      </svg>
                    )}
                  </button>
                ) : undefined
              }
              leadingElement={leadingElement}
              leadingPaddingClass={leadingPaddingClass}
              onHeightChange={handleTextareaHeightChange}
            />
          </div>
        </form>
      </div>
    </ContentContainer>
  );
}
