import type { ArtifactRef, PublicHandoffReference } from '@hyperneo/shared/types/artifact-file';
import { useEffect, useRef, useReducer } from 'preact/hooks';
import { readArtifactPreview } from '../../lib/artifact-preview-client.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { connectionState } from '../../lib/state.ts';
import { limitedRead, THUMBNAIL_MAX_BYTES } from '../../lib/live-file-client.ts';
import { type GalleryPhoto, PhotoThumbnail } from '../PhotoLightbox.tsx';
import { t } from '../../lib/i18n/index.ts';
import { openArtifactPreview } from '../../lib/artifact-preview-store.ts';
import { formatBytes, KIND_LABELS } from './ArtifactPreview.tsx';

type SavedImage = { controller: AbortController; url?: string };

function releaseImage(image: SavedImage) {
  image.controller.abort();
  if (image.url) URL.revokeObjectURL(image.url);
}

function readImage(id: string, signal: AbortSignal, thumbnail = false) {
  return limitedRead(signal, async () => {
    const hub = await connectionManager.getHub();
    signal.throwIfAborted();
    let preview = await readArtifactPreview(hub, id, signal);
    if (thumbnail && preview.state === 'daemon_unavailable' && !signal.aborted)
      preview = await readArtifactPreview(hub, id, signal);
    if (preview.state !== 'ready' || !preview.image) throw new Error('unavailable');
    return preview.image;
  });
}

async function loadImage(id: string, entry: SavedImage) {
  const { signal } = entry.controller;
  const blob = await readImage(id, signal, true);
  signal.throwIfAborted();
  const image = new Image();
  const url = URL.createObjectURL(blob);
  try {
    image.src = url;
    await image.decode();
    if (!signal.aborted) entry.url = url;
  } finally {
    if (!entry.url) URL.revokeObjectURL(url);
  }
}

function useSavedImages(ids: string[]) {
  const connected = connectionState.value === 'connected';
  const key = JSON.stringify(ids);
  const entries = useRef(new Map<string, SavedImage>()).current;
  const [, refresh] = useReducer<number, void>((revision) => revision + 1, 0);
  useEffect(
    () => () => {
      entries.forEach(releaseImage);
      entries.clear();
    },
    [entries]
  );
  useEffect(() => {
    const wanted = new Set(ids);
    for (const [id, entry] of entries) {
      if (wanted.has(id) && (connected || entry.url)) continue;
      releaseImage(entry);
      entries.delete(id);
    }
    if (!connected) return;
    for (const id of wanted) {
      if (entries.has(id)) continue;
      const entry: SavedImage = { controller: new AbortController() };
      entries.set(id, entry);
      void loadImage(id, entry)
        .then(() => {
          if (entry.url && !entry.controller.signal.aborted) refresh();
        })
        .catch(() => {
          if (entries.get(id) === entry) entries.delete(id);
        });
    }
  }, [connected, key]);
  return entries;
}

export function ArtifactCards({
  artifacts,
  source,
}: {
  artifacts?: readonly (ArtifactRef | PublicHandoffReference)[];
  source?: { kind: 'question' | 'publication'; id: string };
}) {
  const images =
    artifacts?.filter((item): item is ArtifactRef => !('type' in item) && item.kind === 'image') ??
    [];
  const entries = useSavedImages(
    images.filter((item) => item.byteLength <= THUMBNAIL_MAX_BYTES).map((item) => item.artifactId)
  );
  if (!artifacts?.length) return null;
  const photos = images.flatMap<GalleryPhoto & { pageId: string }>(
    ({ artifactId, title, byteLength }) => {
      const page = { pageId: artifactId, label: title };
      if (byteLength > THUMBNAIL_MAX_BYTES)
        return [{ ...page, load: (signal: AbortSignal) => readImage(artifactId, signal) }];
      const src = entries.get(artifactId)?.url;
      return src ? [{ ...page, src }] : [];
    }
  );
  const rows = artifacts.filter(
    (item) => 'type' in item || !photos.some((photo) => photo.pageId === item.artifactId)
  );
  return (
    <ul aria-label={t('artifact.attached')} class="mt-3 flex flex-col items-stretch gap-1.5">
      {photos.length > 0 && (
        <li class="flex flex-wrap gap-2">
          {photos.map((photo, index) => (
            <figure key={photo.pageId} class="w-32 max-w-full">
              <PhotoThumbnail
                src={'src' in photo ? photo.src : undefined}
                label={photo.label}
                photos={photos}
                showLabels
                startIndex={index}
                style={{ width: '8rem', height: '6rem' }}
              />
              <figcaption class="break-words text-center text-sm">
                {photo.label}
                <button
                  type="button"
                  class="block w-full text-xs text-accent"
                  aria-label={t('artifact.openNamed', { name: photo.label })}
                  onClick={() =>
                    openArtifactPreview({ kind: 'artifact', artifactId: photo.pageId }, photo.label)
                  }
                >
                  {t('artifact.openPreview')}
                </button>
              </figcaption>
            </figure>
          ))}
        </li>
      )}
      {rows.map((artifact) =>
        'type' in artifact ? (
          <li key={JSON.stringify(artifact)} class="w-full">
            <button
              type="button"
              disabled={!source}
              aria-label={t('artifact.openNamed', { name: artifact.name })}
              onClick={() =>
                source &&
                openArtifactPreview(
                  { kind: 'reference', source, reference: artifact.name, handoff: artifact },
                  artifact.name
                )
              }
              class="w-full break-words rounded-[10px] border border-line bg-surface px-3 py-2 text-left text-sm hover:bg-fill-soft disabled:opacity-60"
            >
              <span class="text-fg-muted">{t('artifact.workerFile')}</span>
              {' · '}
              {`${artifact.name} · ${formatBytes(artifact.byteLength)} · `}
              <span class="text-accent">
                {source ? t('artifact.openPreview') : t('artifact.workerUnlisted')}
              </span>
            </button>
          </li>
        ) : (
          <li key={artifact.artifactId} class="w-full">
            <button
              type="button"
              aria-label={t('artifact.openNamed', { name: artifact.title })}
              aria-description={t('artifact.savedAttachment')}
              onClick={() =>
                openArtifactPreview(
                  { kind: 'artifact', artifactId: artifact.artifactId },
                  artifact.title
                )
              }
              class="w-full break-words rounded-[10px] border border-line bg-surface px-3 py-2 text-left text-sm hover:bg-fill-soft"
            >
              <span class="text-fg-muted">{t('artifact.savedAttachment')}</span>
              {' · '}
              {`${artifact.title} · ${KIND_LABELS[artifact.kind]} · ${formatBytes(artifact.byteLength)} · `}
              <span class="text-accent">{t('artifact.openPreview')}</span>
            </button>
          </li>
        )
      )}
    </ul>
  );
}
