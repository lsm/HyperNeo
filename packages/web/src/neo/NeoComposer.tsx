import type { NeoFlightOrigin } from './neo-send-flight.ts';
import './neo-composer.css';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { Spinner } from '../components/ui/Spinner.tsx';
import type { SessionStore } from '../lib/session-store.ts';
import { connectionState } from '../lib/state.ts';
import {
  combineVoiceSubmission,
  submitVoiceSendIntent,
  type VoiceSendOutcome,
} from '../lib/voice/voice-audio-outbox.ts';
import { getVoiceRecord, type VoiceRecordEntry } from '../lib/voice/voice-audio-store.ts';
import { NeoAttachments } from './NeoAttachments.tsx';
import { neoWaitingLine } from './NeoBusyRow.tsx';
import { NeoIcon } from './NeoIcon.tsx';
import { type NeoPreference, NeoPreferences } from './NeoPreferences.tsx';
import { NeoQuoteBar } from './NeoQuoteBar.tsx';
import { NeoVoice, type VoicePhase } from './NeoVoice.tsx';
import {
  attachmentDocuments,
  attachmentMessage,
  NEO_FILE_ACCEPT,
  NEO_VIDEO_ACCEPT,
  type NeoAttachment,
  useNeoAttachments,
} from './neo-attachments.ts';
import { type createNeoIntakeClient, type NeoQuote, neoQuoteExcerpt } from './neo-intake.ts';
import { useCoarsePointer } from './useCoarsePointer.ts';
import { VoiceDraftPreview } from '../components/voice/VoiceDraftPreview.tsx';
import type { NeoPreviewReference } from '@hyperneo/shared/types/neo-preview-context';

export function neoEnterSends(
  keyboard: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
  coarsePointer: boolean
): boolean {
  const modifierSend = keyboard.metaKey || keyboard.ctrlKey;
  return coarsePointer ? modifierSend : !keyboard.shiftKey || modifierSend;
}

const snapshotVoiceSend = (superpipe({})('neo.voice-send-snapshot') as PipelineAPI)
  .input(['draft', 'files', 'quote', 'preview'])
  .pipe(
    (
      draft: string,
      files: NeoAttachment[],
      quote: NeoQuote | undefined,
      preview: NeoPreviewReference | undefined
    ) => {
      const captured = structuredClone(
        files.filter((file) => file.kind !== 'video' || file.uploaded === file.size)
      );
      const videos = captured.flatMap((file) => (file.kind === 'video' ? [file.video] : []));
      return {
        sendDraft: draft,
        sendContext: {
          suffix: attachmentDocuments(captured).join('\n\n'),
          images: captured.flatMap((file) => (file.kind === 'image' ? [file.image] : [])),
          ...(videos.length ? { videos } : {}),
          attachmentIds: captured.map((file) => file.id),
          ...(quote ? { quote: structuredClone(quote) } : {}),
        },
        previewContext: preview ? { ...preview } : undefined,
      };
    },
    ['draft', 'files', 'quote', 'preview'],
    'snapshot'
  )
  .end('snapshot') as (
  draft: string,
  files: NeoAttachment[],
  quote: NeoQuote | undefined,
  preview: NeoPreviewReference | undefined
) => Pick<VoiceRecordEntry, 'sendDraft' | 'sendContext' | 'previewContext'>;

export function NeoComposer({
  store,
  sessionId,
  draft,
  onDraft,
  onError,
  onAttachError,
  onTranscript,
  onSend,
  preference,
  onPreferenceSaved,
  quote,
  onCancelQuote,
  forSession,
  onStop,
  previewContext,
  onCancelPreview,
  previewCandidate,
  onRebindPreview,
  onPreviewCapture,
  onVoiceSend,
}: {
  onVoiceSend?: () => void;
  previewContext?: NeoPreviewReference;
  onCancelPreview?: () => void;
  previewCandidate?: NeoPreviewReference;
  onRebindPreview?: () => void;
  onPreviewCapture?: () => void;
  forSession?: boolean;
  onStop?: () => void;
  preference?: NeoPreference;
  quote?: NeoQuote;
  onCancelQuote?: () => void;
  onPreferenceSaved?: () => void;
  store: SessionStore;
  sessionId: string;
  draft: string;
  onDraft: (value: string) => void;
  onError: (message: string) => void;
  onAttachError?: (message: string) => void;
  onTranscript: (text: string) => void;
  onSend: (
    input: Parameters<ReturnType<typeof createNeoIntakeClient>['send']>[0],
    from?: NeoFlightOrigin
  ) => ReturnType<ReturnType<typeof createNeoIntakeClient>['send']>;
}) {
  const idSuffix = forSession ? '-session' : '';
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const coarsePointer = useCoarsePointer();
  const [voicePhase, setVoicePhase] = useState<VoicePhase>('idle');
  const [liveText, setLiveText] = useState('');
  const [finalText, setFinalText] = useState('');
  const onLiveText = useCallback((text: string, final: string) => {
    setLiveText(text);
    setFinalText(final);
  }, []);
  const voiceBusy = voicePhase !== 'idle';
  const showVoiceRecording = voicePhase === 'recording' || voicePhase === 'working';
  const transcribingVoice = voicePhase === 'drafting' || voicePhase === 'sending';
  const recordingVoice = voicePhase === 'recording';
  const listening = recordingVoice || voicePhase === 'working';
  const attachments = useNeoAttachments(sessionId);
  const hasAttachments = attachments.files.length > 0 || attachments.reading > 0;
  const boundPreview = forSession ? undefined : previewContext;
  const currentPreview = useRef(boundPreview);
  currentPreview.current = boundPreview;
  const needsDraft = hasAttachments || !!quote || !!boundPreview;
  const agentState = store.agentState.value;
  const noNetwork = agentState.status === 'rate_limit_cooldown' && agentState.reason === 'network';
  const waitingLine = forSession ? null : neoWaitingLine(agentState);
  const attention = !!store.error.value || noNetwork || !!waitingLine;
  const collapsed =
    !focused &&
    !preferencesOpen &&
    !draft &&
    !needsDraft &&
    !attention &&
    !transcribingVoice &&
    !liveText;
  const pressedPointers = useRef(new Set<number>());
  const collapsePending = useRef(false);
  const collapseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelCollapse = () => {
    if (collapseTimer.current) clearTimeout(collapseTimer.current);
    collapseTimer.current = null;
  };
  useEffect(
    () => () => {
      if (collapseTimer.current) clearTimeout(collapseTimer.current);
    },
    []
  );
  useEffect(() => {
    const press = (event: PointerEvent) => {
      pressedPointers.current.add(event.pointerId);
    };
    const release = (event: PointerEvent) => {
      pressedPointers.current.delete(event.pointerId);
      if (pressedPointers.current.size || !collapsePending.current) return;
      collapsePending.current = false;
      collapseTimer.current = setTimeout(() => {
        collapseTimer.current = null;
        if (pressedPointers.current.size) {
          collapsePending.current = true;
          return;
        }
        setFocused(false);
      }, 0);
    };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', release, true);
    return () => {
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('pointerup', release, true);
      document.removeEventListener('pointercancel', release, true);
    };
  }, []);
  const blur = () => {
    if (pressedPointers.current.size) collapsePending.current = true;
    else setFocused(false);
  };
  const focusComposer = () => {
    cancelCollapse();
    collapsePending.current = false;
    setFocused(true);
  };
  const showStop =
    !!onStop && store.isWorking.value && !voiceBusy && !draft.trim() && !hasAttachments;
  const quoteAuthor = quote?.author === 'You' ? t('chat.you') : 'Neo';
  const thought = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (quote) thought.current?.focus();
  }, [quote]);
  const wasVoiceBusy = useRef(false);
  const idleHeight = useRef(0);
  useLayoutEffect(() => {
    const el = thought.current;
    if (el) {
      const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 26;
      el.style.height = 'auto';
      const full = el.scrollHeight;
      const height = Math.min(Math.max(full, line), line * (collapsed ? 1 : 8));
      el.style.height = `${height}px`;
      el.style.overflowY = !collapsed && full > line * 8 ? 'auto' : 'hidden';
      idleHeight.current = height;
      if (wasVoiceBusy.current && !coarsePointer) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }
    wasVoiceBusy.current = showVoiceRecording;
  }, [showVoiceRecording, coarsePointer, draft, collapsed]);
  const finishVoice = useRef<((intent: 'draft' | 'send') => boolean) | null>(null);
  const registerFinishVoice = useCallback(
    (finish: ((intent: 'draft' | 'send') => boolean) | null) => {
      finishVoice.current = finish;
    },
    []
  );
  const fileInput = useRef<HTMLInputElement>(null);
  const sendingText = useRef<string | null>(null);
  const sendingQuote = useRef<NeoQuote | undefined>(undefined);
  const alive = useRef(true);
  const currentSession = useRef(sessionId);
  currentSession.current = sessionId;
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  const currentQuote = useRef(quote);
  currentQuote.current = quote;
  useLayoutEffect(
    () => () => {
      alive.current = false;
    },
    []
  );
  const connected = connectionState.value === 'connected';
  async function send() {
    if (recordingVoice || voicePhase === 'drafting') {
      if (attachments.reading || attachments.uploading) {
        onError(t(attachments.reading ? 'composer.stillReading' : 'composer.stillUploading'));
        return;
      }
      if (finishVoice.current?.('send')) return;
    }
    const submitted = draft;
    const files = attachments.files;
    if (!submitted.trim() && !files.length) return;
    if ((voiceBusy && voicePhase !== 'drafting') || noNetwork) return;
    if (!connected) {
      onError(t('composer.reconnecting'));
      return;
    }
    if (attachments.reading || attachments.uploading) {
      onError(t(attachments.reading ? 'composer.stillReading' : 'composer.stillUploading'));
      return;
    }
    if (sendingText.current === submitted) return;
    sendingText.current = submitted;
    sendingQuote.current = quote;
    setSending(true);
    onError('');
    const current = () => alive.current && currentSession.current === sessionId;
    try {
      const images = files.flatMap((file) => (file.kind === 'image' ? [file.image] : []));
      const videos = files.flatMap((file) => (file.kind === 'video' ? [file.video] : []));
      const content = attachmentMessage(submitted, files);
      const box = thought.current?.getBoundingClientRect();
      const top = quote
        ? thought.current?.form?.querySelector('[data-quote-bar]')?.getBoundingClientRect().y
        : box?.y;
      const media = files.flatMap((file, index) => {
        if (file.kind === 'video') return [];
        const chip = thought.current?.form?.querySelector(
          `[data-attachment="${CSS.escape(file.id)}"]`
        );
        const source = file.kind === 'image' ? chip?.querySelector('img') : chip;
        const bounds = source?.getBoundingClientRect();
        const order = files.slice(0, index).filter((item) => item.kind === file.kind).length;
        return bounds?.width && bounds.height
          ? [{ from: bounds, file, target: `${file.kind === 'image' ? 'photo' : 'file'}-${order}` }]
          : [];
      });
      const from =
        !forSession && box?.width && box.height
          ? {
              x: box.x,
              y: top ?? box.y,
              width: box.width,
              height: box.bottom - (top ?? box.y),
              ...(media.length ? { media } : {}),
            }
          : undefined;
      attachments.remove(files.map((file) => file.id));
      const input = {
        sessionId,
        text: content,
        images,
        ...(videos.length ? { videos } : {}),
        ...(quote ? { quote } : {}),
        ...(boundPreview ? { previewContext: boundPreview } : {}),
      };
      await (from ? onSend(input, from) : onSend(input)).catch(() => undefined);
    } finally {
      if (sendingText.current === submitted) {
        sendingText.current = null;
        sendingQuote.current = undefined;
        if (current()) setSending(false);
      }
    }
  }
  async function sendVoice(
    record: VoiceRecordEntry,
    transcript: string
  ): Promise<VoiceSendOutcome> {
    if (
      record.sendText === undefined &&
      !record.sendContext &&
      (hasAttachments || quote || (record.intent !== 'send' && boundPreview))
    )
      return { kind: 'unconfirmed' };
    const composed =
      record.sendText ??
      combineVoiceSubmission(record.sendDraft ?? draft, transcript, record.sendContext?.suffix);
    if (!composed.trim() || !connected || noNetwork) return { kind: 'unconfirmed' };
    onError('');
    const hub = connectionManager.getHubIfConnected();
    if (!hub) return { kind: 'unconfirmed' };
    try {
      const outcome = await submitVoiceSendIntent(hub, record, composed);
      if (
        outcome.kind === 'accepted' &&
        alive.current &&
        currentSession.current === sessionId &&
        currentDraft.current === draft &&
        draft === record.sendDraft &&
        (!currentPreview.current ||
          (currentPreview.current.artifactId === record.previewContext?.artifactId &&
            currentPreview.current.snapshot === record.previewContext?.snapshot)) &&
        (!currentQuote.current ||
          (!!record.sendContext?.quote &&
            JSON.stringify(currentQuote.current) === JSON.stringify(record.sendContext.quote)))
      )
        onDraft('');
      if (
        outcome.kind === 'accepted' &&
        record.sendContext &&
        alive.current &&
        currentSession.current === sessionId
      ) {
        attachments.remove(record.sendContext.attachmentIds);
        if (
          record.sendContext.quote &&
          JSON.stringify(currentQuote.current) === JSON.stringify(record.sendContext.quote)
        )
          onCancelQuote?.();
      }
      if (outcome.kind === 'refused' && alive.current) onError(outcome.reason);
      return outcome;
    } catch {
      return { kind: 'unconfirmed' };
    }
  }
  const showQuote = quote && (!sending || quote !== sendingQuote.current);
  const frame =
    collapsed && !showVoiceRecording
      ? 'border-line shadow-composer'
      : `${showVoiceRecording ? 'border-accent/60' : 'border-transparent'} shadow-composer`;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      onPointerDown={(event) => {
        if (collapsed && (event.target as Element).closest('button')) event.preventDefault();
      }}
      onFocusIn={focusComposer}
      onFocusOut={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) blur();
      }}
      class={`neo-composer-input ${collapsed ? 'is-collapsed' : 'is-focused'} ${showVoiceRecording ? 'is-recording' : ''} ${transcribingVoice ? 'is-transcribing' : ''} ${frame} pointer-events-auto relative rounded-3xl border px-2 ${collapsed ? 'py-1.5' : 'pt-4 pb-1'} backdrop-blur-xl transition-colors`}
    >
      {boundPreview && (
        <div class="mb-2 flex min-w-0 items-center gap-2 px-2 text-xs text-fg-muted">
          <span role="status" class="min-w-0 flex-1 break-words">
            {t(
              boundPreview.state === 'available'
                ? 'composer.previewBinding'
                : 'composer.previewUnavailable',
              { file: boundPreview.displayName, snapshot: boundPreview.snapshot.slice(0, 8) }
            )}
          </span>
          <button
            type="button"
            aria-label={t('composer.removePreview')}
            class="shrink-0 rounded-full p-2 hover:bg-fill-soft hover:text-fg"
            onClick={onCancelPreview}
          >
            <NeoIcon name="close" class="!h-3 !w-3" />
          </button>
        </div>
      )}
      {!forSession &&
        previewCandidate &&
        (previewCandidate.artifactId !== boundPreview?.artifactId ||
          previewCandidate.snapshot !== boundPreview?.snapshot) && (
          <button
            type="button"
            class="mb-2 px-2 text-xs text-accent hover:underline"
            onClick={onRebindPreview}
          >
            {t('composer.usePreview')}
          </button>
        )}
      {showQuote && (
        <div
          role="region"
          class="px-2"
          aria-label={t('composer.replyingToExcerpt', {
            author: quoteAuthor,
            excerpt: neoQuoteExcerpt(quote.text),
          })}
        >
          <NeoQuoteBar
            author={quote.author}
            excerpt={neoQuoteExcerpt(quote.text)}
            labelId={`neo-quote-label${idSuffix}`}
          >
            <button
              type="button"
              aria-label={t('composer.removeReply')}
              title={t('composer.removeReplyTitle')}
              class="p-2 text-fg-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              onClick={() => {
                onCancelQuote?.();
                thought.current?.focus();
              }}
            >
              <NeoIcon name="close" class="!h-3 !w-3" />
            </button>
          </NeoQuoteBar>
        </div>
      )}
      {attachments.files.length > 0 && (
        <div class="px-2">
          <NeoAttachments files={attachments.files} onRemove={attachments.remove} />
        </div>
      )}
      {attachments.reading > 0 && (
        <p role="status" class="mb-2 px-2 text-xs text-fg-muted">
          {t('composer.reading')}
        </p>
      )}
      <input
        ref={fileInput}
        type="file"
        multiple
        accept={forSession ? NEO_FILE_ACCEPT : NEO_VIDEO_ACCEPT}
        aria-label={t('composer.attach')}
        class="hidden"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void attachments.add(files, onAttachError ?? onError, !forSession);
        }}
      />
      {showVoiceRecording ? (
        <VoiceDraftPreview
          text={draft}
          start={draft.length}
          end={draft.length}
          transcribing={false}
          interim={liveText}
          finalText={finalText}
          newLine
          hint={listening ? t('composer.listening') : undefined}
          minHeightPx={idleHeight.current || undefined}
          class="neo-composer-draft max-h-composer-draft px-2 text-[17px] leading-[22px] text-fg"
        />
      ) : (
        <textarea
          ref={thought}
          id={`neo-thought${idSuffix}`}
          aria-label={forSession ? t('session.message') : t('composer.message')}
          aria-describedby={showQuote ? `neo-quote-label${idSuffix}` : undefined}
          value={draft}
          readOnly={voicePhase === 'starting'}
          onInput={(event) => onDraft(event.currentTarget.value)}
          onPaste={(event) => {
            if (voicePhase === 'starting') return;
            const files = Array.from(event.clipboardData?.files ?? []);
            if (files.length) {
              event.preventDefault();
              void attachments.add(files, onAttachError ?? onError, !forSession);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && quote && !event.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              onCancelQuote?.();
              return;
            }
            if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
            if (
              neoEnterSends(
                { shiftKey: event.shiftKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey },
                coarsePointer
              )
            ) {
              event.preventDefault();
              void send();
            }
          }}
          onFocus={focusComposer}
          rows={1}
          maxLength={16000}
          placeholder={t(
            collapsed
              ? forSession
                ? 'session.message'
                : 'composer.message'
              : coarsePointer
                ? 'composer.placeholderTouch'
                : 'composer.placeholderKeys'
          )}
          class={`w-full ${collapsed ? '' : 'px-2'} resize-none bg-transparent text-[17px] leading-[22px] text-fg placeholder:text-fg-faint focus:outline-none`}
        />
      )}
      <span
        role="status"
        class={`neo-composer-status px-2 min-w-0 items-center justify-center gap-2 text-xs text-fg-muted ${
          !showVoiceRecording && attention ? 'flex w-full' : 'hidden'
        }`}
      >
        {showVoiceRecording
          ? null
          : noNetwork
            ? t('composer.noNetwork')
            : store.error.value
              ? t('chat.notice.needs_you')
              : waitingLine}
      </span>
      <div class="neo-composer-toolbar mt-1 flex flex-nowrap items-center justify-between gap-2">
        <div class="neo-composer-tools flex flex-1 min-w-0 items-center gap-1">
          <button
            type="button"
            aria-label={t('composer.attach')}
            title={t('composer.attachTitle')}
            disabled={voiceBusy}
            onClick={() => fileInput.current?.click()}
            class="group grid size-11 shrink-0 place-items-center rounded-full text-fg hover:text-accent"
          >
            <span class="grid size-8 place-items-center rounded-full group-hover:bg-fill-soft">
              <NeoIcon name="plus" strokeWidth={2.64} />
            </span>
          </button>
          <div class="neo-composer-preferences min-w-0">
            <NeoPreferences
              sessionId={sessionId}
              store={store}
              onError={onError}
              preference={preference}
              onSaved={onPreferenceSaved}
              onMenuOpenChange={setPreferencesOpen}
              forSession={forSession}
            />
          </div>
        </div>
        <div
          class={`neo-composer-actions flex min-w-0 items-center ml-auto ${showVoiceRecording || transcribingVoice ? 'flex-1 gap-4' : 'shrink-0 gap-4'}`}
        >
          <div
            class={`flex min-w-0 items-center ${showVoiceRecording || transcribingVoice ? 'flex-1 gap-4' : ''}`}
          >
            <NeoVoice
              door={forSession ? 'session' : undefined}
              previewContext={boundPreview}
              onPreviewCapture={onPreviewCapture}
              sessionId={sessionId}
              connected={connected}
              draftText={draft}
              onTranscript={onTranscript}
              onPrepareSend={() => {
                onVoiceSend?.();
                return snapshotVoiceSend(draft, attachments.files, quote, boundPreview);
              }}
              onSendVoice={async (text, recordId) => {
                const record = await getVoiceRecord(recordId);
                if (!record) return { kind: 'unconfirmed' } as const;
                return sendVoice(record, text);
              }}
              onSendHandle={registerFinishVoice}
              onError={onError}
              onPhase={setVoicePhase}
              onLiveText={onLiveText}
            />
          </div>
          {showStop && (
            <button
              type="button"
              aria-label={t('composer.stop')}
              title={t('composer.stop')}
              onClick={onStop}
              class="neo-composer-turn-control group grid h-11 w-11 shrink-0 place-items-center focus-visible:outline-none"
            >
              <span class="grid h-8 w-11 place-items-center rounded-control bg-send text-send-fg group-hover:opacity-90 group-disabled:opacity-50 transition group-active:scale-[0.98] group-focus-visible:ring-2 group-focus-visible:ring-accent group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-bg">
                <NeoIcon name="stop" class="!h-3.5 !w-3.5" />
              </span>
            </button>
          )}
          {!showStop && (!collapsed || showVoiceRecording) && (
            <button
              type="submit"
              disabled={
                voicePhase === 'starting' ||
                (noNetwork && !recordingVoice && voicePhase !== 'drafting') ||
                (!voiceBusy && !draft.trim() && !hasAttachments)
              }
              class="neo-composer-turn-control group grid h-11 w-11 shrink-0 place-items-center focus-visible:outline-none disabled:cursor-not-allowed"
              aria-label={t(recordingVoice ? 'composer.stopSend' : 'composer.send')}
              aria-busy={voicePhase === 'sending'}
              title={recordingVoice ? t('composer.stopSendTitle') : undefined}
            >
              <span class="grid h-8 w-11 place-items-center rounded-control bg-send text-send-fg group-hover:opacity-90 group-disabled:opacity-50 transition group-active:scale-[0.98] group-focus-visible:ring-2 group-focus-visible:ring-accent group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-bg">
                {voicePhase === 'sending' ? (
                  <Spinner size="sm" color="border-current" />
                ) : (
                  <NeoIcon name="up" class="!size-4.5" strokeWidth={2.93} />
                )}
              </span>
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
