import { type GalleryPhoto, PhotoThumbnail } from '../components/PhotoLightbox.tsx';
import { neoSentWords, neoSplitSentMessage, type NeoSentFile } from './neo-attachments.ts';
import { NeoFileChip, NeoSentFiles } from './NeoAttachments.tsx';
import { previewLinkedReferenceCandidates } from '@hyperneo/shared/types/artifact-reference';
import {
  formatNeoAnsweredCard,
  type NeoAnsweredCard,
} from '@hyperneo/shared/types/neo-answered-card';
import { type NeoQuestionEntry, type NeoReplyTo } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoConversationAskPageItem,
  NeoConversationImageRef,
} from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoSessionNoticeGroup } from '@hyperneo/shared/types/neo-snapshot';
import type { ComponentChildren } from 'preact';
import { memo } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ArtifactCards } from '../components/artifacts/ArtifactCards.tsx';
import { FileReferenceCards } from '../components/artifacts/FileReferenceCards.tsx';
import MarkdownRenderer from '../components/chat/MarkdownRenderer.tsx';
import { ContentDisclosureControl } from '../components/ui/ContentDisclosureControl.tsx';
import { CopyButton } from '../components/ui/CopyButton.tsx';
import { connectionManager } from '../lib/connection-manager.ts';
import { isMessageKey, t } from '../lib/i18n/index.ts';
import { copyToClipboard } from '../lib/utils.ts';
import { type NeoAskItem, readNeoConversationImage } from './conversation-ask-client.ts';
import {
  NEO_MESSAGE_STATUS_LABELS,
  NEO_MESSAGE_STATUS_TITLES,
  type NeoMessageStatus,
} from './message-status.ts';
import { neoQuestionAnswerLabel, type CardAnswer, QuestionBox } from './NeoAskTodos.tsx';
import { NeoSessionMark } from './NeoCardParts.tsx';
import { NeoClampedText } from './NeoClampedText.tsx';
import { NeoIcon } from './NeoIcon.tsx';
import { messageTime } from './NeoMessage.tsx';
import { NeoMessageMenu, neoMessageMenuActions, useNeoMessageMenu } from './NeoMessageMenu.tsx';
import { NeoPreviewReference } from './NeoPreviewReference.tsx';
import { NeoPublicationSession } from './NeoPublicationSession.tsx';
import { archiveChat } from './archive-chat.ts';
import { ConfirmModal } from '../components/ui/ConfirmModal.tsx';
import { NeoPublicationHistory } from './NeoPublicationHistory.tsx';
import { NeoQuoteBar } from './NeoQuoteBar.tsx';
import {
  type NeoPendingAsk,
  type NeoQuote,
  neoPublicationQuoteExcerpt,
  neoQuoteExcerpt,
} from './neo-intake.ts';
import { projectNeoMessageImageSources } from './neo-message-images.ts';
import type {
  NeoPublicConversation as Conversation,
  NeoPublicEntry,
} from './public-conversation.ts';
import {
  type NeoCardReplyLine,
  neoCardReplyTitle,
  type NeoPublicationCardDisplay,
  type NeoPublicationCardLine,
} from './public-conversation.ts';
import { neoMessageAnchor } from './reply-context.ts';
import {
  handoffNativeSessionLink,
  neoAppLabel,
  neoSessionKind,
  neoSessionLink,
  noteOtherMachine,
} from './work-driver.ts';
import { neoPublicationText } from './todo-status.ts';

export type NeoEditUndelivered = (ask: NeoAskItem) => boolean | void | Promise<boolean | void>;
export type NeoRetryUndelivered = (ask: NeoAskItem) => Promise<boolean>;
type AskPhoto = { kind: 'inline'; src: string } | { kind: 'ref'; ref: NeoConversationImageRef };

function publicAskPhotos(content: NeoAskItem['content']): AskPhoto[] {
  if (typeof content === 'string') return [];
  return content.flatMap((block: NeoConversationAskPageItem['content'][number]): AskPhoto[] =>
    block.type === 'image_ref'
      ? [{ kind: 'ref', ref: block }]
      : projectNeoMessageImageSources([block]).map((src) => ({ kind: 'inline', src }))
  );
}

function SentMedia({
  photos,
  files,
  conversationId,
}: {
  photos: AskPhoto[];
  files: NeoSentFile[];
  conversationId: string;
}) {
  const gallery = photos.map((photo, index) => ({
    label: t('chat.attachedPhoto', { n: String(index + 1) }),
    ...(photo.kind === 'inline'
      ? { src: photo.src }
      : { load: () => loadPublicPhoto(conversationId, photo.ref.imageId) }),
  }));
  if (!photos.length && !files.length) return null;
  return (
    <div
      class="mb-3 flex flex-wrap justify-end gap-2"
      onPointerDown={(event) => event.preventDefault()}
    >
      {photos.map((photo, index) => (
        <div
          key={photo.kind === 'ref' ? photo.ref.imageId : index}
          data-flight={`photo-${index}`}
          class="max-w-full self-start"
        >
          {photo.kind === 'ref' ? (
            <RefPhoto
              conversationId={conversationId}
              photo={photo.ref}
              photos={gallery}
              startIndex={index}
              label={gallery[index].label}
            />
          ) : (
            <PhotoThumbnail
              src={photo.src}
              photos={gallery}
              startIndex={index}
              label={gallery[index].label}
            />
          )}
        </div>
      ))}
      <NeoSentFiles files={files} />
    </div>
  );
}

function photoBox(ref: NeoConversationImageRef) {
  if (!ref.width || !ref.height) return { width: '8rem', height: '8rem' };
  return {
    width: `${Math.round(ref.width * Math.min(1, 256 / ref.height))}px`,
    aspectRatio: `${ref.width} / ${ref.height}`,
  };
}

const PHOTO_CACHE_CHARS = 48 * 1024 * 1024;
const loadedPhotos = new Map<string, string>();
let loadedPhotoChars = 0;

function cachedPhoto(key: string): string | undefined {
  const src = loadedPhotos.get(key);
  if (src === undefined) return undefined;
  loadedPhotos.delete(key);
  loadedPhotos.set(key, src);
  return src;
}

function keepPhoto(key: string, src: string) {
  loadedPhotoChars -= loadedPhotos.get(key)?.length ?? 0;
  loadedPhotos.delete(key);
  loadedPhotos.set(key, src);
  loadedPhotoChars += src.length;
  for (const [oldest, value] of loadedPhotos) {
    if (loadedPhotoChars <= PHOTO_CACHE_CHARS || oldest === key) break;
    loadedPhotos.delete(oldest);
    loadedPhotoChars -= value.length;
  }
}

async function loadPublicPhoto(conversationId: string, imageId: string) {
  const key = `${conversationId}/${imageId}`;
  const cached = cachedPhoto(key);
  if (cached) return cached;
  const read = await readNeoConversationImage({ conversationId, imageId }, () =>
    connectionManager.getHub()
  );
  if (read.state !== 'ready') throw new Error('unavailable');
  const src = `data:${read.image.media_type};base64,${read.image.data}`;
  keepPhoto(key, src);
  return src;
}

function RefPhoto({
  conversationId,
  photo,
  label,
  photos,
  startIndex,
}: {
  photos: GalleryPhoto[];
  startIndex: number;
  conversationId: string;
  photo: NeoConversationImageRef;
  label: string;
}) {
  const key = `${conversationId}/${photo.imageId}`;
  const cached = cachedPhoto(key);
  const [view, setView] = useState<
    { state: 'idle' | 'loading' | 'failed' } | { state: 'ready'; src: string }
  >(cached ? { state: 'ready', src: cached } : { state: 'idle' });
  const frame = useRef<HTMLButtonElement>(null);
  const [openWhenReady, setOpenWhenReady] = useState(false);
  const load = async () => {
    setView({ state: 'loading' });
    try {
      setView({ state: 'ready', src: await loadPublicPhoto(conversationId, photo.imageId) });
    } catch {
      setView({ state: 'failed' });
    }
  };
  useEffect(() => {
    const element = frame.current;
    if (view.state !== 'idle' || !element || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void load();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [view.state, key]);
  const box = photoBox(photo);
  if (view.state === 'ready')
    return (
      <PhotoThumbnail
        photos={photos}
        startIndex={startIndex}
        src={view.src}
        label={label}
        style={box}
        initiallyOpen={openWhenReady}
      />
    );
  const loading = view.state === 'loading';
  return (
    <div class="flex max-w-full flex-col items-start gap-1">
      <button
        type="button"
        aria-label={t('chat.openNamed', { name: label.toLowerCase() })}
        aria-busy={loading}
        disabled={loading}
        ref={frame}
        onClick={() => {
          setOpenWhenReady(true);
          void load();
        }}
        style={box}
        class="relative max-w-full cursor-zoom-in overflow-hidden rounded-xl border bg-fill-soft"
      >
        {photo.thumbnail ? (
          <img
            src={`data:${photo.thumbnail.mediaType};base64,${photo.thumbnail.data}`}
            alt={label}
            class="h-full w-full object-cover"
          />
        ) : (
          <span
            role="img"
            aria-label={label}
            class="flex h-full w-full items-center justify-center text-xs text-fg-faint"
          >
            {t('chat.photo')}
          </span>
        )}
        {loading && (
          <span
            role="status"
            aria-label={t('chat.loadingPhoto')}
            class="absolute inset-0 m-auto h-5 w-5 animate-spin rounded-full border-2 border-current border-t-transparent text-fg-faint"
          />
        )}
      </button>
      {view.state === 'failed' && (
        <button
          type="button"
          class="text-xs text-danger hover:underline"
          onClick={() => {
            setOpenWhenReady(true);
            void load();
          }}
        >
          {t('chat.photoRetry')}
        </button>
      )}
    </div>
  );
}

type ReplyLabels = ReadonlyMap<string, { label: string; askId: string; coded?: true }>;

export function neoMessageReplyLabels(entries: Conversation['entries']): ReplyLabels {
  return new Map(
    entries.flatMap((entry) =>
      entry.kind === 'ask'
        ? [
            [
              `message:${entry.ask.requestId}`,
              { label: neoQuoteExcerpt(publicAskText(entry.ask.content)), askId: '' },
            ] as const,
          ]
        : entry.kind === 'publication'
          ? [
              [
                `message:${entry.publication.publicationId}`,
                {
                  label: neoPublicationQuoteExcerpt(entry.publication),
                  askId: '',
                  ...(entry.publication.textCodes ? { coded: true as const } : {}),
                },
              ] as const,
            ]
          : []
    )
  );
}

export function publicAskText(content: NeoAskItem['content']): string {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : [])
    .flatMap((block: unknown) => {
      if (!block || typeof block !== 'object') return [];
      const item = block as { type?: unknown; text?: unknown };
      return item.type === 'text' && typeof item.text === 'string' ? [item.text] : [];
    })
    .join('\n\n');
}

const RESTORED_KEY = 'neo:restored-undelivered';

function restoredUndelivered(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RESTORED_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function markRestored(requestId: string) {
  try {
    const ids = [...restoredUndelivered().filter((id) => id !== requestId), requestId];
    localStorage.setItem(RESTORED_KEY, JSON.stringify(ids.slice(-200)));
  } catch {}
}

const NOTICES_SHOWN = 5;

export type NeoSessionMute = {
  muted: ReadonlySet<string>;
  onMute: (key: string, muted: boolean) => void;
};

function NoticeRow({
  entryKey,
  group,
  mute,
  onOpen,
}: {
  entryKey: string;
  group: NeoSessionNoticeGroup;
  mute?: NeoSessionMute;
  onOpen?: (link: string, label: string) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? group.notices : group.notices.slice(0, NOTICES_SHOWN);
  const more = group.notices.length - shown.length;
  const time = messageTime(new Date(group.at).toISOString());
  return (
    <div
      role="note"
      data-public-entry={entryKey}
      class="neo-arrive mx-auto max-w-[94%] text-xs text-fg-muted"
    >
      {shown.map((notice, index) => {
        const link = neoSessionLink(notice.link, notice.ref.daemon);
        return (
          <div
            key={notice.key + notice.at}
            data-notice={notice.key}
            class="grid grid-cols-[4.5rem_minmax(0,1fr)_minmax(4.5rem,auto)] items-center"
          >
            {mute ? (
              <button
                type="button"
                class="min-h-9 justify-self-start rounded-md px-3 text-left text-fg-faint hover:bg-fill-soft hover:text-fg"
                aria-label={t(mute.muted.has(notice.key) ? 'chat.unmuteNamed' : 'chat.muteNamed', {
                  name: notice.title,
                })}
                onClick={() => mute.onMute(notice.key, !mute.muted.has(notice.key))}
              >
                {t(mute.muted.has(notice.key) ? 'chat.unmute' : 'chat.mute')}
              </button>
            ) : (
              <span />
            )}
            <span class="min-w-0 break-words px-1 py-1 text-center">
              {index === 0 && time && (
                <time dateTime={time.iso} title={time.full} class="mr-2 text-[11px] text-fg-faint">
                  {time.label}
                </time>
              )}
              {notice.worker?.label ?? `${neoAppLabel(notice.ref.adapter)} · ${notice.title}`}{' '}
              <span class={notice.kind === 'needs_you' ? 'font-medium text-fg' : ''}>
                {t(`chat.notice.${notice.kind}`)}
              </span>
            </span>
            {link && onOpen && notice.ref.adapter === 'claude-desktop' ? (
              <span class="justify-self-end">
                <NeoPublicationSession
                  session={notice.ref}
                  label={t('chat.openNamed', { name: notice.title })}
                  onOpen={onOpen}
                />
              </span>
            ) : link ? (
              <a
                href={link}
                onClick={(event) => {
                  if (handoffNativeSessionLink(link)) event.preventDefault();
                  noteOtherMachine(link, notice.ref.daemon);
                }}
                class="flex min-h-9 items-center gap-1.5 justify-self-end rounded-md px-3 text-accent hover:bg-fill-soft"
                aria-label={t('chat.openNamed', { name: notice.title })}
              >
                <NeoSessionMark kind={neoSessionKind(notice.ref.adapter, link)} />
                {t('todo.open')}
              </a>
            ) : (
              <span />
            )}
          </div>
        );
      })}
      {more > 0 && (
        <p class="text-center">
          <button type="button" class="text-accent hover:underline" onClick={() => setAll(true)}>
            {t('chat.more', { count: String(more) })}
          </button>
        </p>
      )}
    </div>
  );
}

const FLASH_MS = 1500;
const SEEK_PAGES = 9;

export type NeoChatQuestionActions = {
  disabled: boolean;
  onAnswer: (questionId: string, answer: CardAnswer) => Promise<void> | void;
  onHold: (questionId: string, held: boolean) => void;
  onDiscard?: (questionId: string) => void;
  onReply?: (question: NeoQuestionEntry) => void;
  onOpen?: (link: string, title: string) => void;
};

function ChatQuestionRow({
  title,
  question,
  actions,
  onOpenCard,
  labels,
  onSeek,
}: {
  title: string;
  question: NeoQuestionEntry;
  actions: NeoChatQuestionActions;
  onOpenCard?: () => void;
  labels: ReadonlyMap<string, { label: string; askId: string }>;
  onSeek: (messageId: string) => void;
}) {
  const source = question.replyTo?.[0];
  const words = (source && labels.get(`message:${source}`)?.label.trim()) || undefined;
  return (
    <div class="rounded-2xl border border-line p-4" data-chat-question={question.id}>
      {source && (
        <div data-reply-to={`message:${source}`}>
          <NeoQuoteBar
            excerpt={
              words === undefined
                ? t('chat.cardReplyQuoteMissing')
                : t('chat.cardReplyQuote', { words })
            }
            onOpen={() => onSeek(source)}
          />
        </div>
      )}
      {(onOpenCard || title !== question.text) && (
        <button
          type="button"
          class="block w-full break-words text-left text-sm font-medium text-fg hover:underline focus-visible:outline-accent"
          disabled={!onOpenCard}
          onClick={onOpenCard}
        >
          {title}
        </button>
      )}
      <QuestionBox
        question={question}
        anchored={false}
        disabled={actions.disabled}
        onOpen={actions.onOpen}
        onAnswer={(answer) => actions.onAnswer(question.id, answer)}
        onDiscard={actions.onDiscard && (() => actions.onDiscard!(question.id))}
        onReply={actions.onReply && (() => actions.onReply!(question))}
        hold={{ held: false, toggle: () => actions.onHold(question.id, true) }}
      />
    </div>
  );
}

const cardReplyLineClass = 'break-words px-px text-sm text-fg-faint';
const chatRecapWidth = 'max-w-[94%] max-md:max-w-full';

function CardReplyText({ asked, outcome }: { asked: string; outcome: string }) {
  return (
    <>
      <span class="block">{asked}</span>
      {outcome && <span class="block">{outcome}</span>}
    </>
  );
}

function AnsweredCardLine({
  card,
  onOpen,
}: {
  card: NeoAnsweredCard;
  onOpen?: (anchor: string) => void;
}) {
  const { question, answer } = formatNeoAnsweredCard(card, (key, params) =>
    isMessageKey(key) ? t(key, params) : key
  );
  return (
    <button
      type="button"
      data-chat-answer={card.questionId}
      class={`block text-left hover:underline ${chatRecapWidth} ${cardReplyLineClass}`}
      disabled={!onOpen}
      onClick={() => onOpen?.(`neo-ref-question-${card.questionId}`)}
    >
      <CardReplyText
        asked={t('chat.cardReplyAsked', { title: question })}
        outcome={t('chat.cardReplyChose', { answer })}
      />
    </button>
  );
}

function CardReplyLine({
  line,
  anchor,
  onOpen,
}: {
  line: NeoCardReplyLine;
  anchor?: { 'data-message-ref': string; id: string };
  onOpen?: () => void;
}) {
  const question = line.question;
  const answer = question && neoQuestionAnswerLabel(question, line.todos);
  const asked = t('chat.cardReplyAsked', { title: line.title.split('\n')[0].slice(0, 120) });
  const outcome =
    line.outcome === 'answered' && answer !== null
      ? t('chat.cardReplyChose', { answer })
      : line.outcome === 'held'
        ? t('chat.cardReplyHeld')
        : line.outcome === 'withdrawn'
          ? t('chat.cardReplyWithdrawn')
          : '';
  return onOpen ? (
    <button
      type="button"
      data-card-reply-line
      class={`block max-w-full text-left hover:underline ${cardReplyLineClass}`}
      onClick={onOpen}
    >
      <CardReplyText asked={asked} outcome={outcome} />
    </button>
  ) : (
    <p data-card-reply-line {...anchor} class={`${chatRecapWidth} ${cardReplyLineClass}`}>
      <CardReplyText asked={asked} outcome={outcome} />
    </p>
  );
}

function PublicationCard({
  card,
  actions,
  labels,
  onSeek,
  onOpenWork,
}: {
  card: NeoPublicationCardDisplay;
  actions?: NeoChatQuestionActions;
  labels: ReadonlyMap<string, { label: string; askId: string }>;
  onSeek: (messageId: string) => void;
  onOpenWork?: (anchor: string) => void;
}) {
  const { id } = card.display === 'result' ? card.line.question : card.question;
  const onOpen = onOpenWork && (() => onOpenWork(`neo-ref-question-${id}`));
  if (card.display === 'result') return <CardReplyLine line={card.line} onOpen={onOpen} />;
  if (card.display === 'chip')
    return (
      <button
        type="button"
        class="inline-flex max-w-full items-baseline gap-2 rounded-full border border-line px-3 py-1 text-left text-sm hover:bg-fill-soft focus-visible:outline-accent"
        onClick={onOpen}
        disabled={!onOpen}
      >
        <span class="min-w-0 break-words">{card.title}</span>
        <span class="shrink-0 text-xs text-fg-muted">{t('chat.cardChipOpen')}</span>
      </button>
    );
  return actions ? (
    <ChatQuestionRow
      title={card.title}
      question={card.question}
      actions={actions}
      onOpenCard={onOpen}
      labels={labels}
      onSeek={onSeek}
    />
  ) : null;
}

function flashMessage(target: Element) {
  const disclosure = target.closest('details');
  if (disclosure) disclosure.open = true;
  target.scrollIntoView({ block: 'center' });
  target.classList.remove('neo-message-flash');
  void (target as HTMLElement).offsetWidth;
  target.classList.add('neo-message-flash');
  setTimeout(() => target.classList.remove('neo-message-flash'), FLASH_MS);
}

function revealMessage(messageId: string): boolean {
  const target = document.querySelector(`[data-message-ref="${messageId}"]`);
  if (target) flashMessage(target);
  return !!target;
}

type ReplyLabel = ReplyLabels extends ReadonlyMap<string, infer Label> ? Label : never;

function ReplyQuote({
  replyTo,
  label,
  onSeek,
  onOpenWork,
}: {
  replyTo: NeoReplyTo;
  onOpenWork?: (anchor: string) => void;
  label?: ReplyLabel;
  onSeek?: (messageId: string) => void;
}) {
  if (replyTo.kind !== 'message') {
    const excerpt = replyTo.excerpt ?? label?.label;
    return (
      <NeoQuoteBar
        author={excerpt === undefined ? undefined : 'Neo'}
        excerpt={excerpt}
        onOpen={() =>
          onOpenWork
            ? onOpenWork(`neo-ref-${replyTo.kind}-${replyTo.id}`)
            : (
                document.getElementById(`neo-ref-${replyTo.kind}-${replyTo.id}`) ??
                document.querySelector(`[data-ask="${label?.askId}"]`)
              )?.scrollIntoView({ block: 'center' })
        }
      />
    );
  }
  return (
    <NeoQuoteBar
      author={replyTo.author && (replyTo.author === 'user' ? 'You' : 'Neo')}
      excerpt={label?.coded ? label.label : (replyTo.excerpt ?? label?.label)}
      onOpen={() => (onSeek ? onSeek(replyTo.id) : revealMessage(replyTo.id))}
    />
  );
}

type PublicEntryProps = {
  entry: NeoPublicEntry;
  cardContent?: ComponentChildren;
  arrive?: boolean;
  status?: NeoMessageStatus;
  onOpenWork?: (anchor: string) => void;
  onOpenSession?: (link: string, label: string) => void;
  onSeek?: (messageId: string) => void;
  replyLabel?: ReplyLabel;
  onQuote?: (quote: NeoQuote) => void;
  onEditUndelivered?: NeoEditUndelivered;
  onRetryUndelivered?: NeoRetryUndelivered;
};

const samePublicEntry = (prev: PublicEntryProps, next: PublicEntryProps) =>
  [...new Set([...Object.keys(prev), ...Object.keys(next)])].every((key) => {
    if (key === 'cardContent')
      return prev.cardContent === next.cardContent || (!prev.cardContent && !next.cardContent);
    if (key === 'replyLabel')
      return (
        prev.replyLabel === next.replyLabel ||
        (prev.replyLabel?.label === next.replyLabel?.label &&
          prev.replyLabel?.askId === next.replyLabel?.askId &&
          prev.replyLabel?.coded === next.replyLabel?.coded)
      );
    if (key !== 'entry')
      return prev[key as keyof PublicEntryProps] === next[key as keyof PublicEntryProps];
    const [a, b] = [prev.entry, next.entry];
    return (
      a === b ||
      (a.key === b.key &&
        (a.kind === 'ask' && b.kind === 'ask'
          ? a.ask === b.ask
          : a.kind === 'publication' &&
            b.kind === 'publication' &&
            a.publication === b.publication &&
            a.replyTo === b.replyTo))
    );
  });

const PublicEntry = memo(function PublicEntry({
  entry,
  arrive = true,
  onEditUndelivered,
  onRetryUndelivered,
  replyLabel,
  onQuote,
  onSeek,
  onOpenWork,
  onOpenSession,
  status,
  cardContent,
}: PublicEntryProps) {
  const ask = entry.kind === 'ask' ? entry.ask : null;
  const undelivered = ask?.messageStatus === 'failed' || ask?.delivery?.state === 'failed';
  const publication = entry.kind === 'publication' ? entry.publication : null;
  const [expanded, setExpanded] = useState(false);
  const [history, setHistory] = useState(false);
  const [copiedAt, setCopiedAt] = useState(0);
  const bubbleText = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const menu = useNeoMessageMenu();
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [showReason, setShowReason] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [restored, setRestored] = useState(
    () => !!ask && restoredUndelivered().includes(ask.requestId)
  );
  const [restoring, setRestoring] = useState(false);
  const short = publication ? neoPublicationText(publication).trim() : '';
  const full = publication?.textCodes
    ? short
    : (publication?.display?.fullText ?? publication?.fullText ?? '').trim();
  const hasDetails = !!short && !!full && full !== short && publication?.verbatim !== true;
  const photos = ask ? publicAskPhotos(ask.content) : [];
  const words = ask ? publicAskText(ask.content) : '';
  const sent = neoSplitSentMessage(words);
  const storedShort = publication
    ? neoPublicationText({ ...publication, display: undefined }).trim()
    : '';
  const storedFull = publication?.textCodes ? storedShort : (publication?.fullText ?? '').trim();
  const storedDetails =
    !!storedShort && !!storedFull && storedFull !== storedShort && publication?.verbatim !== true;
  const copyText = ask
    ? neoSentWords(words, photos.length > 0)
    : storedDetails
      ? `${storedShort}\n\n${storedFull}`
      : storedFull || storedShort;
  const text = ask
    ? neoSentWords(sent.words, photos.length > 0)
    : hasDetails
      ? short
      : full || short;
  const quoteText = publication ? neoPublicationQuoteExcerpt(publication) : text || copyText;
  const references = useMemo(
    () => ({
      text: publication ? previewLinkedReferenceCandidates(text).map((item) => item.reference) : [],
      full: publication ? previewLinkedReferenceCandidates(full).map((item) => item.reference) : [],
    }),
    [publication, text, full]
  );
  const referenceSource = publication
    ? {
        kind: 'publication' as const,
        id: publication.publicationId,
        ...(publication.revisionId ? { revisionId: publication.revisionId } : {}),
      }
    : undefined;
  const time = messageTime((ask ?? publication)!.createdAt);
  const author = publication ? 'Neo' : t('chat.you');
  const notDelivered = t(ask?.delivery?.reason ? 'chat.refused' : 'chat.notDelivered');
  const links = publication?.links.filter((link) => link.kind === 'work') ?? [];
  const anchor = ask
    ? neoMessageAnchor(ask.askOrigin.sessionId, ask.askOrigin.messageId)
    : publication
      ? neoMessageAnchor(publication.conversationId, `publication-${publication.publicationId}`)
      : '';
  const messageId = ask?.requestId ?? publication?.publicationId ?? '';
  const replyTo = { kind: 'message' as const, id: messageId };
  return (
    <article
      ref={article}
      tabIndex={-1}
      id={anchor || undefined}
      data-message-ref={messageId || undefined}
      data-public-entry={entry.key}
      class={`${arrive ? 'neo-arrive ' : ''}neo-message w-fit break-words focus:outline-none ${ask ? 'neo-message-user ml-auto max-w-[88%]' : 'neo-message-assistant mr-auto max-w-[94%] max-md:w-full max-md:max-w-full'}`}
      {...(copyText.trim() ? menu.bind : {})}
    >
      <div
        class={`mb-2 flex flex-wrap items-baseline gap-x-2 px-1 text-xs ${ask ? 'justify-end' : ''}`}
      >
        <span class="neo-message-name font-medium">{author}</span>
        {time && (
          <time dateTime={time.iso} title={time.full} class="neo-message-time text-[11px]">
            {time.label}
          </time>
        )}
        {publication && (publication.editedAt || publication.revisions?.length) ? (
          <span data-publication-edited class="text-[11px] text-fg-faint">
            {t('chat.edited')}
          </span>
        ) : null}
        {publication?.session && onOpenSession && (
          <span class="ml-auto self-center">
            <NeoPublicationSession
              key={publication.session}
              session={publication.session}
              onOpen={onOpenSession}
            />
          </span>
        )}
        {ask && !undelivered && (
          <span
            role="img"
            aria-label={t('chat.accepted')}
            title={t('chat.acceptedTitle')}
            class="inline-flex self-center text-fg-faint"
          >
            <NeoIcon name="received" class="!h-3.5 !w-3.5" />
          </span>
        )}
        {ask && status && (
          <span
            data-message-status={status}
            title={NEO_MESSAGE_STATUS_TITLES[status]}
            class={`text-[11px] ${
              status === 'failed'
                ? 'text-danger'
                : status === 'disconnected' || status === 'stale'
                  ? 'text-warning'
                  : status === 'working'
                    ? 'text-accent'
                    : 'text-fg-faint'
            }`}
          >
            {NEO_MESSAGE_STATUS_LABELS[status]}
          </span>
        )}
        {undelivered && (
          <span
            role="img"
            aria-label={notDelivered}
            title={notDelivered}
            class="inline-flex self-center text-danger"
          >
            <NeoIcon name="alert" class="!h-3.5 !w-3.5" />
          </span>
        )}
      </div>
      <SentMedia photos={photos} files={sent.files} conversationId={ask?.conversationId ?? ''} />
      {ask?.videoAttachments?.map((reference) => (
        <NeoPreviewReference key={reference.artifactId} reference={reference} />
      ))}
      {(!ask || text || ask.replyTo || ask.previewContext) && (
        <div
          class={`neo-message-bubble rounded-2xl border px-4 py-3 ${ask ? 'rounded-tr-sm' : 'rounded-tl-sm'} ${undelivered ? '!border-danger' : ''}`}
        >
          <NeoPreviewReference reference={ask?.previewContext} />
          {ask?.replyTo && (
            <div data-reply-to={`${ask.replyTo.kind}:${ask.replyTo.id}`}>
              <ReplyQuote
                replyTo={ask.replyTo}
                label={replyLabel}
                onSeek={onSeek}
                onOpenWork={onOpenWork}
              />
            </div>
          )}

          {(() => {
            const fold = (
              <div class="mt-1 flow-root">
                <ContentDisclosureControl
                  expanded={expanded}
                  onToggle={() => setExpanded(!expanded)}
                />
              </div>
            );
            const more = hasDetails && !expanded ? fold : undefined;
            const body = /^[\s]*\d+[.)]?[\s]*$/.test(text) ? (
              <p class="whitespace-pre-wrap text-base leading-relaxed">{text}</p>
            ) : (
              <MarkdownRenderer
                content={text}
                references={references.text}
                referenceSource={referenceSource}
                class={`neo-markdown neo-markdown-${ask ? 'user' : 'assistant'} text-base leading-relaxed`}
              />
            );
            return (
              <>
                <div ref={bubbleText}>
                  {ask ? <NeoClampedText text={text}>{body}</NeoClampedText> : body}
                </div>
                {more}
                {hasDetails && expanded && (
                  <div
                    data-publication-details
                    class="mt-3 rounded-[10px] bg-fill-soft px-3 pt-1 pb-2 text-sm text-fg-muted"
                    style={{ '--prose-fg': 'var(--fg-muted)' }}
                  >
                    <div class="-mr-2 mb-1 flex items-center justify-between">
                      <span class="text-xs text-fg-faint">{t('ask.details')}</span>
                      <CopyButton text={storedFull} label={t('chat.copyDetails')} />
                    </div>
                    <MarkdownRenderer
                      content={full}
                      references={references.full}
                      referenceSource={referenceSource}
                      class="neo-markdown neo-markdown-assistant text-sm leading-relaxed"
                    />
                    {fold}
                  </div>
                )}
                {referenceSource && (
                  <FileReferenceCards
                    source={referenceSource}
                    text={text}
                    details={full}
                    media={publication?.media}
                  />
                )}
                {publication && (
                  <ArtifactCards
                    artifacts={publication.artifacts}
                    source={{ kind: 'publication', id: publication.publicationId }}
                  />
                )}
                {publication && links.length > 0 && (
                  <ul
                    aria-label={t('chat.scenes')}
                    class="mt-3 flex flex-wrap gap-3 text-sm text-accent"
                  >
                    {links.map((link) => (
                      <li key={JSON.stringify([link.kind, link.id])}>
                        <span>{link.label}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            );
          })()}
        </div>
      )}
      {cardContent && <div class="mt-2">{cardContent}</div>}
      {publication &&
      !publication.cardReply &&
      (publication.editedAt || publication.revisions?.length) ? (
        <div class="flow-root mt-1">
          {history && <NeoPublicationHistory publication={publication} id={`${anchor}-history`} />}
          <ContentDisclosureControl
            expanded={history}
            onToggle={() => setHistory(!history)}
            aria-label={t('chat.editedHistory')}
            aria-controls={`${anchor}-history`}
          />
        </div>
      ) : null}
      {undelivered && (
        <div class="flow-root mt-1 whitespace-pre-wrap break-words px-1 text-xs text-danger">
          {ask?.delivery?.reason ? (
            <span>{ask.delivery.reason}</span>
          ) : (
            showReason && <span>{notDelivered}</span>
          )}
          {!ask?.delivery?.reason && (
            <ContentDisclosureControl
              expanded={showReason}
              onToggle={() => setShowReason(!showReason)}
              aria-label={notDelivered}
            />
          )}
          {ask?.delivery?.supersededBy && <span class="ml-2">{t('chat.retried')}</span>}
        </div>
      )}
      <div
        class={`neo-message-tools ${undelivered ? '' : 'neo-message-quiet-tools'} mt-1 flex items-center gap-2 ${ask ? 'justify-end' : ''}`}
      >
        {undelivered &&
          ask?.delivery?.reason &&
          !ask.delivery.supersededBy &&
          onRetryUndelivered && (
            <button
              type="button"
              disabled={retrying}
              class="text-sm text-accent hover:underline disabled:opacity-50"
              onClick={() => {
                setRetrying(true);
                void onRetryUndelivered(ask).then(
                  (accepted) => {
                    if (!accepted) setRetrying(false);
                  },
                  () => setRetrying(false)
                );
              }}
            >
              {t('chat.retry')}
            </button>
          )}
        {undelivered && onEditUndelivered && !restored && !ask?.videoAttachments?.length && (
          <button
            type="button"
            aria-label={t('chat.editResend')}
            title={t('chat.editResend')}
            disabled={restoring}
            onClick={() => {
              const settle = (result: boolean | void) => {
                setRestoring(false);
                if (result === false) return;
                markRestored(ask!.requestId);
                setRestored(true);
              };
              const result = onEditUndelivered(ask!);
              if (!(result instanceof Promise)) return settle(result);
              setRestoring(true);
              void result.then(settle, () => settle(false));
            }}
            class="neo-message-action rounded-full p-1.5 text-fg-muted hover:bg-fill-soft hover:text-fg"
          >
            <NeoIcon name="edit" class="!h-4 !w-4" />
          </button>
        )}
        <CopyButton
          text={copyText}
          label={t(ask ? 'chat.copyYours' : 'chat.copyNeo')}
          disabled={!copyText.trim()}
          copiedAt={copiedAt}
        />
        {onQuote && quoteText.trim() && (
          <button
            type="button"
            aria-label={t(ask ? 'chat.replyYours' : 'chat.replyNeo')}
            title={t('chat.reply')}
            class="neo-message-action rounded p-1.5 text-fg-muted transition-colors hover:bg-fill-strong hover:text-fg-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            onClick={() =>
              onQuote({
                author: ask ? 'You' : 'Neo',
                text: quoteText,
                anchor,
                replyTo,
              })
            }
          >
            <NeoIcon name="reply" />
          </button>
        )}
      </div>
      {menu.at && !!copyText.trim() && (
        <NeoMessageMenu
          at={menu.at}
          actions={neoMessageMenuActions({
            hasText: !!copyText.trim(),
            canReply: !!onQuote && !!copyText.trim(),
            canArchive: !!publication?.session && !!onOpenSession,
          })}
          onClose={menu.close}
          returnFocus={() => article.current}
          onPick={(action) =>
            ({
              select: () => {
                const target = bubbleText.current;
                if (target) window.getSelection()?.selectAllChildren(target);
              },
              copy: () =>
                void copyToClipboard(copyText).then((ok) => {
                  if (ok) setCopiedAt(Date.now());
                }),
              reply: () =>
                onQuote?.({ author: ask ? 'You' : 'Neo', text: quoteText, anchor, replyTo }),
              archive: () => setConfirmArchive(true),
            })[action]()
          }
        />
      )}
      {confirmArchive && publication?.session && (
        <ConfirmModal
          isOpen
          onClose={() => setConfirmArchive(false)}
          onConfirm={() => {
            setConfirmArchive(false);
            void archiveChat(publication.session!);
          }}
          title={t('chat.archiveConfirmTitle')}
          message={t('chat.archiveConfirmBody')}
          confirmText={t('chat.archive')}
          cancelText={t('artifact.cancel')}
        />
      )}
    </article>
  );
}, samePublicEntry);

export function PendingAsk({
  ask,
  onRetry,
  onEdit,
}: {
  ask: NeoPendingAsk;
  onRetry?: (requestId: string) => void;
  onEdit?: (requestId: string) => void;
}) {
  const photos: AskPhoto[] = ask.images.map((image) => ({
    kind: 'inline',
    src: `data:${image.media_type};base64,${image.data}`,
  }));
  const sent = neoSplitSentMessage(ask.text);
  const words = neoSentWords(sent.words, photos.length > 0);
  const failed = ask.state === 'failed';
  const transcribing = ask.voice === 'transcribing';
  const [showReason, setShowReason] = useState(false);
  const time = messageTime(ask.createdAt);
  const notSent = ask.reason ? t('chat.notSentReason', { reason: ask.reason }) : t('chat.notSent');
  return (
    <article
      data-pending-ask={ask.requestId}
      class="neo-arrive neo-message neo-message-user ml-auto w-fit max-w-[88%] break-words"
    >
      <div class="mb-2 flex flex-wrap items-baseline justify-end gap-x-2 px-1 text-xs">
        <span class="neo-message-name font-medium">{t('chat.you')}</span>
        {time && (
          <time dateTime={time.iso} title={time.full} class="neo-message-time text-[11px]">
            {time.label}
          </time>
        )}
        {ask.state === 'sending' && (
          <span
            role="img"
            aria-label={t('chat.sending')}
            title={t('chat.sending')}
            class="inline-block h-3 w-3 animate-spin self-center rounded-full border-[1.5px] border-current border-t-transparent text-fg-faint"
          />
        )}
        {ask.state === 'accepted' && (
          <span
            role="img"
            aria-label={t('chat.accepted')}
            title={t('chat.acceptedTitle')}
            class="inline-flex self-center text-fg-faint"
          >
            <NeoIcon name="received" class="!h-3.5 !w-3.5" />
          </span>
        )}
        {failed && (
          <span
            role="img"
            aria-label={notSent}
            title={notSent}
            class="inline-flex self-center text-danger"
          >
            <NeoIcon name="alert" class="!h-3.5 !w-3.5" />
          </span>
        )}
      </div>
      <SentMedia photos={photos} files={sent.files} conversationId={ask.sessionId} />
      {ask.videos?.map((video, index) => (
        <div
          key={index}
          class="mb-3 ml-auto flex w-fit items-center gap-2 rounded-xl border border-line bg-surface px-2 py-2"
        >
          <NeoFileChip name={video.name} size={video.size} />
        </div>
      ))}
      {(words || ask.quote || ask.previewContext || transcribing) && (
        <div
          class={`neo-message-bubble rounded-2xl rounded-tr-sm border px-4 py-3 ${failed ? '!border-danger' : ''}`}
        >
          <NeoPreviewReference reference={ask.previewContext} />
          {ask.quote && (
            <NeoQuoteBar
              author={ask.quote.author}
              excerpt={neoQuoteExcerpt(ask.quote.text)}
              onOpen={() => {
                const target = document.getElementById(ask.quote!.anchor);
                if (target) flashMessage(target);
              }}
            />
          )}

          <NeoClampedText text={words}>
            <p class="whitespace-pre-wrap text-base leading-[1.7]">{words}</p>
          </NeoClampedText>
          {transcribing && (
            <p role="status" class="text-sm text-fg-muted">
              {t('composer.transcribing')}
            </p>
          )}
        </div>
      )}
      {failed && (
        <div class="flow-root mt-1 px-1 text-xs text-danger">
          {showReason && <span>{notSent}</span>}
          <ContentDisclosureControl
            expanded={showReason}
            onToggle={() => setShowReason(!showReason)}
            aria-label={notSent}
          />
        </div>
      )}
      {!failed && <div aria-hidden="true" class="neo-pending-actions mt-1 h-7" />}
      {failed && !ask.voice && (
        <div class="mt-1 flex items-center justify-end gap-1">
          <button
            type="button"
            aria-label={t('chat.retry')}
            title={t('chat.retry')}
            onClick={() => onRetry?.(ask.requestId)}
            class="neo-message-action rounded-full p-1.5 text-fg-muted hover:bg-fill-soft hover:text-fg"
          >
            <NeoIcon name="retry" class="!h-4 !w-4" />
          </button>
          <button
            type="button"
            aria-label={t('chat.edit')}
            title={t('chat.edit')}
            onClick={() => onEdit?.(ask.requestId)}
            class="neo-message-action rounded-full p-1.5 text-fg-muted hover:bg-fill-soft hover:text-fg"
          >
            <NeoIcon name="edit" class="!h-4 !w-4" />
          </button>
        </div>
      )}
    </article>
  );
}

export function NeoPublicConversation({
  conversation,
  skipArrival,
  statuses,
  onRetry,
  onLoadEarlier,
  onOpenWork,
  onOpenSession,
  onEditUndelivered,
  onRetryUndelivered,
  replyLabels,
  mute,
  onQuote,
  questions,
  cardReplyLines,
}: {
  conversation: Conversation;
  questions?: NeoChatQuestionActions;
  cardReplyLines?: ReadonlyMap<string, NeoPublicationCardLine | null>;
  skipArrival?: ReadonlySet<string>;
  replyLabels?: ReadonlyMap<string, { label: string; askId: string }>;
  statuses?: ReadonlyMap<string, NeoMessageStatus>;
  onQuote?: (quote: NeoQuote) => void;
  mute?: NeoSessionMute;
  onEditUndelivered?: NeoEditUndelivered;
  onRetryUndelivered?: NeoRetryUndelivered;
  onRetry?: () => void;
  onLoadEarlier?: () => void;
  onOpenWork?: (anchor: string) => void;
  onOpenSession?: (link: string, label: string) => void;
}) {
  const labels = new Map([...neoMessageReplyLabels(conversation.entries), ...(replyLabels ?? [])]);
  const inlineQuestions = new Set(
    [...(cardReplyLines?.values() ?? [])].flatMap((line) =>
      line && 'display' in line && line.display === 'buttons' ? [line.question.id] : []
    )
  );
  const [seeking, setSeeking] = useState<string | null>(null);
  const seekPages = useRef(0);
  useEffect(() => setSeeking(null), [conversation.conversationId]);
  const canLoadEarlier = conversation.hasEarlier && !!onLoadEarlier;
  useEffect(() => {
    if (!seeking || conversation.status !== 'ready') return;
    const timer = setTimeout(() => {
      if (revealMessage(seeking) || !canLoadEarlier || seekPages.current >= SEEK_PAGES)
        return setSeeking(null);
      seekPages.current += 1;
      onLoadEarlier?.();
    });
    return () => clearTimeout(timer);
  }, [seeking, conversation.entries, conversation.status, canLoadEarlier]);
  const seek = (messageId: string) => {
    if (revealMessage(messageId) || !canLoadEarlier) return setSeeking(null);
    seekPages.current = 0;
    setSeeking(messageId);
  };
  const latest = useRef({
    onOpenWork,
    onOpenSession,
    onEditUndelivered,
    onRetryUndelivered,
    onQuote,
    seek,
  });
  latest.current = {
    onOpenWork,
    onOpenSession,
    onEditUndelivered,
    onRetryUndelivered,
    onQuote,
    seek,
  };
  const entryHandlers = useMemo(
    () => ({
      openWork: (anchor: string) => latest.current.onOpenWork!(anchor),
      openSession: (link: string, label: string) => latest.current.onOpenSession!(link, label),
      editUndelivered: (ask: NeoAskItem) => latest.current.onEditUndelivered!(ask),
      retryUndelivered: (ask: NeoAskItem) => latest.current.onRetryUndelivered!(ask),
      quote: (quote: NeoQuote) => latest.current.onQuote!(quote),
      seek: (messageId: string) => latest.current.seek(messageId),
    }),
    []
  );
  return (
    <div class="space-y-4" aria-label={t('chat.public')}>
      {conversation.status !== 'ready' &&
        (conversation.status === 'unavailable' || conversation.entries.length === 0) && (
          <p role="status" class="text-sm text-fg-muted">
            {conversation.status === 'loading'
              ? t('chat.loading')
              : t(
                  conversation.entries.length > 0 ? 'chat.unavailableRetained' : 'chat.unavailable'
                )}
          </p>
        )}
      {conversation.status === 'unavailable' && onRetry && (
        <button type="button" class="text-sm text-accent hover:underline" onClick={onRetry}>
          {t('chat.retryLoad')}
        </button>
      )}
      {conversation.hasEarlier && <p class="text-xs text-fg-muted">{t('chat.partial')}</p>}
      {conversation.hasEarlier && onLoadEarlier && (
        <button
          type="button"
          class="text-sm text-accent hover:underline"
          disabled={conversation.status !== 'ready'}
          onClick={onLoadEarlier}
        >
          {t('chat.loadEarlier')}
        </button>
      )}
      {conversation.entries.map((entry) => {
        const line =
          entry.kind === 'publication'
            ? cardReplyLines?.get(entry.publication.publicationId)
            : null;
        return entry.kind === 'wake' ? null : entry.kind === 'question' ? (
          questions && !inlineQuestions.has(entry.question.id) ? (
            <ChatQuestionRow
              key={entry.key}
              title={entry.entry?.ask.title ?? t('queue.state.you')}
              question={entry.question}
              actions={questions}
              onOpenCard={onOpenWork && (() => onOpenWork(`neo-ref-question-${entry.question.id}`))}
              labels={labels}
              onSeek={seek}
            />
          ) : null
        ) : entry.kind === 'answer' ? (
          <AnsweredCardLine key={entry.key} card={entry.answer} onOpen={onOpenWork} />
        ) : entry.kind === 'publication' &&
          entry.publication.cardReply &&
          !entry.publication.card ? (
          (() => {
            const { publicationId, conversationId } = entry.publication;
            const ref = {
              'data-message-ref': publicationId,
              id: neoMessageAnchor(conversationId, `publication-${publicationId}`),
            };
            if (line && 'display' in line) {
              return (
                <div key={entry.key} {...ref}>
                  <PublicationCard card={line} actions={questions} labels={labels} onSeek={seek} />
                </div>
              );
            }
            return line === null ? (
              <div key={entry.key} {...ref} class="!mt-0" />
            ) : (
              <CardReplyLine
                key={entry.key}
                anchor={ref}
                line={
                  line
                    ? line
                    : {
                        title: neoCardReplyTitle(entry.publication),
                        outcome: null,
                        question: null,
                        todos: [],
                      }
                }
              />
            );
          })()
        ) : entry.kind === 'notices' ? (
          <NoticeRow
            key={entry.key}
            entryKey={entry.key}
            group={entry.group}
            mute={mute}
            onOpen={onOpenSession && entryHandlers.openSession}
          />
        ) : (
          <PublicEntry
            key={entry.key}
            entry={entry}
            arrive={entry.kind !== 'ask' || !skipArrival?.has(entry.ask.requestId)}
            onOpenWork={onOpenWork && entryHandlers.openWork}
            onOpenSession={onOpenSession && entryHandlers.openSession}
            onEditUndelivered={onEditUndelivered && entryHandlers.editUndelivered}
            onRetryUndelivered={onRetryUndelivered && entryHandlers.retryUndelivered}
            replyLabel={
              entry.kind === 'ask' && entry.ask.replyTo
                ? labels.get(`${entry.ask.replyTo.kind}:${entry.ask.replyTo.id}`)
                : undefined
            }
            onSeek={entryHandlers.seek}
            onQuote={onQuote && entryHandlers.quote}
            cardContent={
              line &&
              'display' in line && (
                <PublicationCard
                  card={line}
                  actions={questions}
                  labels={labels}
                  onSeek={seek}
                  onOpenWork={onOpenWork}
                />
              )
            }
            status={entry.kind === 'ask' ? statuses?.get(entry.ask.requestId) : undefined}
          />
        );
      })}
    </div>
  );
}
