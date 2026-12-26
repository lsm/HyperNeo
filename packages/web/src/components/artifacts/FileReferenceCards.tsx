import {
  previewLinkedReferenceCandidates,
  type PreviewReferenceCandidate,
} from '@hyperneo/shared/types/artifact-reference';
import type { MessageHub } from '@hyperneo/shared';
import type { MediaItem } from '@hyperneo/shared/types/media-present';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  type ArtifactPreviewSource,
  beginPreviewOpen,
  openArtifactPreview,
} from '../../lib/artifact-preview-store.ts';
import { t } from '../../lib/i18n/index.ts';
import { type GalleryPhoto, PhotoLightbox } from '../PhotoLightbox.tsx';
import { ArtifactVideo } from './ArtifactVideo.tsx';
import { galleryPage, readLiveFile, watchLiveFile } from '../../lib/live-file-client.ts';
import { fileRow } from '../../lib/file-row.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { connectionState, systemState } from '../../lib/state.ts';
import { ownerPathLabel } from '../../lib/owner-path-label.ts';

const fileReferences = (superpipe({})('public-file-reference-cards') as PipelineAPI)
  .input(['texts'])
  .pipe(
    (texts: readonly string[]) => {
      const candidates = [
        ...new Map(
          texts.flatMap(previewLinkedReferenceCandidates).map((item) => [item.reference, item])
        ).values(),
      ];
      return candidates.length <= 256 ? candidates : [];
    },
    'texts',
    'candidates'
  )
  .pipe(
    (candidates: PreviewReferenceCandidate[]) => candidates.filter((item) => item.kind === 'local'),
    'candidates',
    'files'
  )
  .end('files') as (
  texts: readonly string[]
) => Extract<PreviewReferenceCandidate, { kind: 'local' }>[];

function InlinePlayer({
  hub,
  target,
  title,
  preview,
}: {
  hub: MessageHub;
  target: Parameters<typeof readLiveFile>[1];
  title: string;
  preview: () => void;
}) {
  const [state, setState] = useState<Blob | 'loading' | 'failed'>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function load() {
    const controller = new AbortController();
    active.current = controller;
    setState('loading');
    try {
      const file = await readLiveFile(hub, target, controller.signal);
      if (!controller.signal.aborted)
        setState(file.kind === 'audio' || file.kind === 'video' ? file.blob : 'failed');
    } catch {
      if (!controller.signal.aborted) setState('failed');
    }
  }
  return (
    <li class="col-span-full min-w-0 rounded-[10px] border border-line bg-surface px-3 py-2 text-sm">
      <div class="flex items-center gap-3">
        {state instanceof Blob ? (
          <span class="min-w-0 flex-1 truncate">{title}</span>
        ) : (
          <button
            type="button"
            class="flex min-w-0 flex-1 items-center gap-2 text-fg"
            disabled={state === 'loading'}
            onClick={load}
          >
            <span aria-hidden="true" class="text-accent">
              ▶
            </span>
            <span class="truncate">{title}</span>
            {state === 'loading'
              ? t('artifact.loading')
              : state === 'failed'
                ? t('artifact.checkAgain')
                : null}
          </button>
        )}
        <button
          type="button"
          class="shrink-0 text-accent"
          aria-label={t('artifact.openCurrentNamed', { name: title })}
          onClick={preview}
        >
          {t('artifact.openPreview')}
        </button>
      </div>
      {state instanceof Blob && (
        <div class="mt-2">
          <ArtifactVideo blob={state} title={title} />
        </div>
      )}
    </li>
  );
}

function FileCard({
  reference,
  path,
  source,
  home,
  openGallery,
  hub,
  media,
}: {
  media?: MediaItem;
  openGallery: (id: string) => void;
  hub: MessageHub | null;
  reference: string;
  path: string;
  source: ArtifactPreviewSource;
  home?: string | null;
}) {
  const title = media?.caption || path.split('/').at(-1) || reference;
  const label = ownerPathLabel(path, home);
  const target = useMemo(
    () => ({ kind: 'reference' as const, source, reference, mediaId: media?.id }),
    [source.kind, source.id, source.revisionId, reference, media?.id]
  );
  const [entry, setEntry] = useState<ReturnType<typeof watchLiveFile>>();
  const current = useRef<ReturnType<typeof watchLiveFile> | undefined>(undefined);
  useEffect(() => {
    const watch =
      hub && media?.availability !== 'unavailable' ? watchLiveFile(hub, target) : undefined;
    current.current = watch;
    setEntry(watch);
    return () => {
      watch?.release();
      current.current = undefined;
    };
  }, [target, hub, media?.availability]);
  const check =
    media?.availability === 'unavailable'
      ? { reason: media.reason }
      : hub
        ? (entry?.state.value ?? 'pending')
        : { reason: 'unavailable' };
  const row = fileRow(check);
  const image =
    typeof check === 'object' && 'ready' in check && check.kind === 'image' ? check : undefined;
  const thumbnail =
    (image && entry?.thumbnail.value) ||
    (media?.thumbnail && `data:${media.thumbnail.mediaType};base64,${media.thumbnail.data}`);
  const status = t(row.label);
  async function tap() {
    if (row.tap === 'check_again' && entry) {
      const intent = beginPreviewOpen();
      const result = await entry.refresh();
      if (intent.signal.aborted || current.current !== entry || fileRow(result).tap !== 'open')
        return;
    } else if (row.tap !== 'open') return;
    if (media) openGallery(media.id);
    else openArtifactPreview({ ...target }, title);
  }
  if (
    hub &&
    source.kind === 'publication' &&
    typeof check === 'object' &&
    'ready' in check &&
    (check.kind === 'audio' || check.kind === 'video')
  ) {
    return (
      <InlinePlayer key={check.version} hub={hub} target={target} title={title} preview={tap} />
    );
  }
  return (
    <li class={thumbnail ? 'min-w-0' : 'col-span-full'}>
      <button
        type="button"
        title={label === path ? reference : label}
        aria-label={
          row.tap === 'open'
            ? t('artifact.openCurrentNamed', { name: title })
            : `${title} · ${status}`
        }
        disabled={row.tap === 'none' || !hub || media?.availability === 'unavailable'}
        onClick={tap}
        class={
          thumbnail
            ? 'block w-full overflow-hidden rounded-[10px]'
            : 'w-full break-words rounded-[10px] border border-line bg-surface px-3 py-2 text-left text-sm hover:bg-fill-soft'
        }
      >
        {thumbnail ? (
          <img src={thumbnail} alt={title} class="h-[72px] w-full object-cover" />
        ) : (
          <>
            {title}
            {image?.width && image.height ? ` · ${image.width} × ${image.height}` : ''}
            {' · '}
            <span class="text-fg-muted">{t('artifact.currentFile')}</span>
            {' · '}
            <span class={row.tap === 'open' ? 'text-accent' : 'text-fg-muted'}>{status}</span>
          </>
        )}
      </button>
    </li>
  );
}

export function FileReferenceCards({
  text,
  details,
  media: listed = [],
  source,
  ownerHome,
}: {
  text: string;
  details?: string;
  media?: readonly MediaItem[];
  source: ArtifactPreviewSource;
  ownerHome?: string | null;
}) {
  const media = listed.filter(
    (item) => item.id.startsWith('ref:') || item.availability === 'unavailable'
  );
  const home = ownerHome === undefined ? systemState.value?.homeDirectory : ownerHome;
  const files = useMemo(
    () => fileReferences(details && details !== text ? [text, details] : [text]),
    [text, details]
  );
  const [gallery, setGallery] = useState<{ photos: GalleryPhoto[]; startIndex: number }>();
  const trigger = useRef<HTMLElement | null>(null);
  const hub = connectionState.value === 'connected' ? connectionManager.getHubIfConnected() : null;
  useEffect(() => setGallery(undefined), [hub]);
  if (!files.length && !media.length) return null;
  function openGallery(id: string) {
    if (!hub) return;
    const pages = media.filter((item) => item.availability !== 'unavailable');
    beginPreviewOpen();
    trigger.current = document.activeElement as HTMLElement;
    setGallery({
      startIndex: pages.findIndex((item) => item.id === id),
      photos: pages.map((item) =>
        galleryPage(
          hub,
          { kind: 'reference', source, reference: item.source, mediaId: item.id },
          item.caption || item.source.split('/').at(-1) || item.source,
          item.kind
        )
      ),
    });
  }
  return (
    <>
      <ul aria-label={t('artifact.fileReferences')} class="mt-3 grid grid-cols-4 gap-1.5">
        {media.map((item) => (
          <FileCard
            key={JSON.stringify([source.kind, source.id, source.revisionId, item.id])}
            reference={item.source}
            media={item}
            openGallery={openGallery}
            path={item.source}
            source={source}
            hub={hub}
            home={home}
          />
        ))}
        {files.map(({ reference, path }) => (
          <FileCard
            key={JSON.stringify([source.kind, source.id, source.revisionId, reference])}
            reference={reference}
            openGallery={openGallery}
            path={path}
            source={source}
            hub={hub}
            home={home}
          />
        ))}
      </ul>
      {gallery && hub && (
        <PhotoLightbox
          {...gallery}
          label={gallery.photos[gallery.startIndex].label}
          onClose={() => {
            setGallery(undefined);
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}
