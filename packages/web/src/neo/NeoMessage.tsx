import { PhotoThumbnail } from '../components/PhotoLightbox.tsx';
import { neoSentWords, neoSplitSentMessage } from './neo-attachments.ts';
import { NeoSentFiles } from './NeoAttachments.tsx';
import type { ChatMessage } from '@hyperneo/shared';
import type { ComponentChildren } from 'preact';
import type { NeoWork } from '@hyperneo/shared/types/neo-context';
import MarkdownRenderer from '../components/chat/MarkdownRenderer.tsx';
import { CopyButton } from '../components/ui/CopyButton.tsx';
import { neoMessageAnchor, type NeoReplyContext } from './reply-context.ts';
import { neoMessagePhotos } from './neo-message-images.ts';
import { NeoIcon } from './NeoIcon.tsx';
import { NeoClampedText } from './NeoClampedText.tsx';

const formats = new Map<string, Intl.DateTimeFormat>();
const formatDate = (date: Date, options: Intl.DateTimeFormatOptions) => {
  const key = JSON.stringify(options);
  let format = formats.get(key);
  if (!format) formats.set(key, (format = new Intl.DateTimeFormat([], options)));
  return format.format(date);
};

export function messageTime(timestamp: unknown, now = new Date()) {
  if (typeof timestamp !== 'number' && typeof timestamp !== 'string') return null;
  if (timestamp === '') return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const today = date.toDateString() === now.toDateString();
  return {
    iso: date.toISOString(),
    full: formatDate(date, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    }),
    label: today
      ? formatDate(date, { hour: 'numeric', minute: '2-digit' })
      : formatDate(date, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' as const } : {}),
        }),
  };
}

export function NeoMessage({
  message,
  text,
  work,
  sessionId,
  replyTo,
  author,
  children,
}: {
  message: ChatMessage;
  text: string;
  work?: NeoWork;
  sessionId?: string;
  replyTo?: NeoReplyContext;
  author?: string;
  children?: ComponentChildren;
}) {
  const user = message.type === 'user';
  const images = neoMessagePhotos(message);
  const gallery = images.map(({ src, fullSrc }, index) => ({
    src: fullSrc ?? src,
    label: `Attached photo ${index + 1}`,
  }));
  const sent = user ? neoSplitSentMessage(text) : { words: text, files: [] };
  const words = user ? neoSentWords(sent.words, images.length > 0) : text;
  const copyDisabled = !words.trim() && !sent.files.length;
  const photos = (images.length > 0 || sent.files.length > 0) && (
    <div class={`mb-3 flex flex-wrap gap-2 ${user ? 'justify-end' : ''}`}>
      {images.map(({ src, fullSrc }, index) => (
        <PhotoThumbnail
          key={index}
          src={src}
          photos={gallery}
          startIndex={index}
          fullSrc={fullSrc}
          label={`Attached photo ${index + 1}`}
        />
      ))}
      <NeoSentFiles files={sent.files} />
    </div>
  );
  const time = messageTime((message as ChatMessage & { timestamp?: number }).timestamp);
  const accepted =
    user &&
    (message as { inputKind?: string }).inputKind === 'human' &&
    !!sessionId?.trim() &&
    !!message.uuid?.trim() &&
    !message.parent_tool_use_id &&
    (!message.session_id || message.session_id === sessionId);
  return (
    <article
      id={sessionId && message.uuid ? neoMessageAnchor(sessionId, message.uuid) : undefined}
      class={`neo-arrive neo-message w-fit break-words ${user ? 'neo-message-user ml-auto max-w-[88%]' : 'neo-message-assistant mr-auto max-w-[94%]'}`}
    >
      <div
        class={`mb-2 flex flex-wrap items-baseline gap-x-2 px-1 text-xs ${user ? 'justify-end' : ''}`}
      >
        <span class="neo-message-name font-medium">{author ?? (user ? 'You' : 'Neo')}</span>
        {time && (
          <time dateTime={time.iso} title={time.full} class="neo-message-time text-[11px]">
            {time.label}
          </time>
        )}
        {accepted && (
          <span
            role="img"
            aria-label="Message accepted"
            title="Accepted by Neo. This does not mean work is complete."
            class="inline-flex self-center text-fg-faint"
          >
            <NeoIcon name="received" class="!h-3.5 !w-3.5" />
          </span>
        )}
      </div>
      {user && photos}
      {(!user || words) && (
        <div
          class={`neo-message-bubble rounded-2xl border px-4 py-3 ${user ? 'rounded-tr-sm' : 'rounded-tl-sm'}`}
        >
          {!user && replyTo && sessionId && (
            <button
              type="button"
              title={replyTo.excerpt}
              aria-label={`Return to your request: ${replyTo.excerpt}`}
              class="mb-2 block max-w-full truncate text-left text-xs text-fg-muted hover:text-accent"
              onClick={() =>
                document
                  .getElementById(neoMessageAnchor(sessionId, replyTo.messageId))
                  ?.scrollIntoView?.({ block: 'nearest' })
              }
            >
              ↩ {replyTo.excerpt}
            </button>
          )}
          {!user && photos}
          {(() => {
            const body = /^\s*\d+[.)]?\s*$/.test(words) ? (
              <p class="whitespace-pre-wrap text-base leading-relaxed">{words}</p>
            ) : (
              <MarkdownRenderer
                content={words}
                class={`neo-markdown ${user ? 'neo-markdown-user' : 'neo-markdown-assistant'} text-base leading-relaxed`}
              />
            );
            return user ? <NeoClampedText text={words}>{body}</NeoClampedText> : body;
          })()}
          {work?.report && !user && (
            <details class="mt-4 border-t border-line pt-3">
              <summary class="cursor-pointer text-sm font-medium text-accent hover:underline">
                Read result · {work.title}
              </summary>
              <div class="mt-3 rounded-xl border border-line bg-surface p-4">
                <p class="mb-3 text-xs text-fg-muted">
                  HyperNeo’s response, not independently verified.
                </p>
                <MarkdownRenderer
                  content={work.report}
                  class="neo-markdown neo-markdown-assistant text-base leading-relaxed"
                />
                <CopyButton text={work.report} label="Copy work result" />
              </div>
            </details>
          )}
        </div>
      )}
      <div class={`mt-1 flex items-center gap-3 ${user ? 'justify-end' : ''}`}>
        <CopyButton
          text={text}
          label={user ? 'Copy your message' : 'Copy Neo’s message'}
          disabled={copyDisabled}
        />
      </div>
      {children}
    </article>
  );
}
