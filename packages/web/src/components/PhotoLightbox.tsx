import { fileRow } from '../lib/file-row.ts';
import { t } from '../lib/i18n/index.ts';
import type { CSSProperties } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ArtifactVideo } from './artifacts/ArtifactVideo.tsx';
import { CopyButton } from './ui/CopyButton.tsx';
import { Portal } from './ui/Portal.tsx';

export const ATTACHMENT_LIGHTBOX_TEST_ID = 'attachment-lightbox';

export type GalleryPhoto = {
  label: string;
  pageId?: string;
  kind?: 'image' | 'video';
  source?: string;
} & ({ src: string } | { load: (signal: AbortSignal) => Promise<Blob | string> });

type GalleryProps = { photos?: readonly GalleryPhoto[]; startIndex?: number; showLabels?: boolean };

export function galleryStep(index: number, count: number, step: number) {
  return Math.max(0, Math.min(count - 1, index + step));
}

function LoadedPhoto({ photo }: { photo: Extract<GalleryPhoto, { load: unknown }> }) {
  const [src, setSrc] = useState<string | Blob>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    void photo
      .load(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (photo.kind === 'video' && typeof result !== 'string') setSrc(result);
        else setSrc(typeof result === 'string' ? result : (url = URL.createObjectURL(result)));
      })
      .catch((cause: Error) => {
        if (!controller.signal.aborted) setError(cause.message);
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [photo.pageId ?? photo]);
  return typeof src === 'object' ? (
    <div
      class="w-[90vw] max-w-3xl [&>video]:max-h-[90vh]"
      onClick={(event) => event.stopPropagation()}
    >
      <ArtifactVideo blob={src} title={photo.label} />
    </div>
  ) : src ? (
    <img src={src} alt={photo.label} class={imageClass} />
  ) : (
    <p role="status" class="rounded bg-surface p-2">
      {t(error ? fileRow({ reason: error }).label : 'artifact.loading')}
    </p>
  );
}

const onVideo = (event: Event) =>
  event.target instanceof Element && !!event.target.closest('video');

const imageClass = 'max-h-[90vh] max-w-[90vw] object-contain rounded-lg shadow-2xl';

export function PhotoLightbox({
  src,
  label,
  photos,
  showLabels,
  startIndex = 0,
  onClose,
}: {
  src?: string;
  label: string;
  onClose: () => void;
} & GalleryProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const touch = useRef<Touch | undefined>(undefined);
  const initial = useRef(photos).current;
  const gallery = initial?.[0]?.pageId ? photos : initial;
  const count = gallery?.length ?? 1;
  const [selection, setSelection] = useState({
    index: startIndex,
    id: gallery?.[startIndex]?.pageId,
  });
  const position = (current: typeof selection) => {
    const found = current.id && gallery?.findIndex((item) => item.pageId === current.id);
    return typeof found === 'number' && found >= 0 ? found : galleryStep(current.index, count, 0);
  };
  const index = position(selection);
  const [more, setMore] = useState(false);
  const move = (step: number) =>
    setSelection((current) => {
      const next = galleryStep(position(current), count, step);
      return { index: next, id: gallery?.[next]?.pageId };
    });
  const photo = gallery?.[index] ?? { src, label };
  useEffect(() => {
    dialog.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      else if (count > 1 && !onVideo(event) && event.key === 'ArrowLeft') move(-1);
      else if (count > 1 && !onVideo(event) && event.key === 'ArrowRight') move(1);
      else if (event.key === 'Tab') {
        const buttons = Array.from(
          dialog.current?.querySelectorAll<HTMLElement>('button:enabled, video[controls]') ?? []
        );
        const position = buttons.findIndex((button) => button === document.activeElement);
        const next =
          event.shiftKey && position < 0
            ? buttons.length - 1
            : (position + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
        (buttons[next] ?? dialog.current)?.focus();
      } else return;
      event.stopPropagation();
      event.preventDefault();
    };
    document.addEventListener('keydown', onKey, { capture: true });
    return () => document.removeEventListener('keydown', onKey, { capture: true });
  }, [onClose, count, gallery]);
  return (
    <Portal into="body">
      <div
        ref={dialog}
        data-testid={ATTACHMENT_LIGHTBOX_TEST_ID}
        role="dialog"
        aria-modal="true"
        aria-label={photo.label}
        tabindex={-1}
        class="fixed inset-0 z-50 flex items-center justify-center p-6 bg-scrim backdrop-blur-sm cursor-zoom-out animate-fadeIn outline-none"
        onClick={onClose}
        onTouchStart={(event) => {
          touch.current =
            event.touches.length === 1 &&
            !onVideo(event) &&
            (window.visualViewport?.scale ?? 1) <= 1
              ? event.touches[0]
              : undefined;
        }}
        onTouchCancel={() => {
          touch.current = undefined;
        }}
        onTouchEnd={(event) => {
          const start = touch.current;
          touch.current = undefined;
          if (!start || count < 2 || (window.visualViewport?.scale ?? 1) > 1) return;
          const end = event.changedTouches[0];
          const dx = end.clientX - start.clientX;
          if (Math.abs(dx) < 45 || Math.abs(dx) <= Math.abs(end.clientY - start.clientY)) return;
          event.preventDefault();
          move(dx < 0 ? 1 : -1);
        }}
      >
        {'load' in photo ? (
          <LoadedPhoto key={photo.pageId ?? index} photo={photo} />
        ) : (
          <img src={photo.src} alt={photo.label} class={imageClass} />
        )}
        {showLabels && (
          <div class="absolute top-5 max-w-[80vw] break-words rounded-xl bg-surface px-3 py-2 text-fg">
            {photo.label}
          </div>
        )}
        {'source' in photo && photo.source && (
          <div
            class="absolute right-5 top-5 flex max-w-[80vw] flex-col items-end gap-1 text-sm text-fg"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              aria-expanded={more}
              class="flex items-center gap-1 rounded-xl bg-surface px-3 py-2"
              onClick={() => setMore((open) => !open)}
            >
              {t('gallery.more')}
              <span aria-hidden="true">{more ? '▴' : '▾'}</span>
            </button>
            {more && (
              <div class="flex w-72 max-w-full items-start gap-2 rounded-xl bg-surface px-3 py-2">
                <code class="min-w-0 flex-1 break-words font-mono text-xs">
                  {photo.source
                    .split('/')
                    .flatMap((part, i) => (i ? ['/', <wbr />, part] : [part]))}
                </code>
                <CopyButton
                  text={photo.source}
                  label={t('gallery.copy')}
                  copiedLabel={t('gallery.copied')}
                />
              </div>
            )}
          </div>
        )}
        {count > 1 && (
          <div
            class="absolute bottom-5 flex items-center gap-3 rounded-xl bg-surface px-3 py-2 text-fg"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              class="p-2 disabled:opacity-40"
              aria-label={t('chat.previousPhoto')}
              disabled={index === 0}
              onClick={() => move(-1)}
            >
              ←
            </button>
            <span aria-live="polite">
              {index + 1} / {count}
            </span>
            <button
              type="button"
              class="p-2 disabled:opacity-40"
              aria-label={t('chat.nextPhoto')}
              disabled={index === count - 1}
              onClick={() => move(1)}
            >
              →
            </button>
          </div>
        )}
      </div>
    </Portal>
  );
}

export function PhotoThumbnail({
  src,
  fullSrc,
  label,
  style,
  initiallyOpen = false,
  photos,
  showLabels,
  startIndex,
}: {
  src?: string;
  fullSrc?: string;
  label: string;
  style?: CSSProperties;
  initiallyOpen?: boolean;
} & GalleryProps) {
  const [open, setOpen] = useState(initiallyOpen);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-label={t('chat.openNamed', { name: label.toLowerCase() })}
        class="block max-w-full cursor-zoom-in rounded-xl"
        onClick={() => setOpen(true)}
      >
        {src ? (
          <img
            src={src}
            alt={label}
            style={style}
            class="max-h-64 max-w-full rounded-xl object-contain"
          />
        ) : (
          <span
            style={style}
            class="flex max-w-full items-center justify-center rounded-xl bg-fill-soft text-sm text-fg-muted"
          >
            {t('chat.photo')}
          </span>
        )}
      </button>
      {open && (
        <PhotoLightbox
          photos={photos && (photos.length > 1 || photos[0]?.pageId) ? photos : undefined}
          showLabels={showLabels}
          startIndex={startIndex}
          src={fullSrc ?? src}
          label={label}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}
