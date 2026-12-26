import type { ArtifactRef, PublicHandoffReference } from '@hyperneo/shared/types/artifact-file';
import { useEffect, useState } from 'preact/hooks';
import { readArtifactPreview } from '../../lib/artifact-preview-client.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { connectionState } from '../../lib/state.ts';
import { PhotoThumbnail } from '../PhotoLightbox.tsx';
import { t } from '../../lib/i18n/index.ts';
import { openArtifactPreview } from '../../lib/artifact-preview-store.ts';
import { formatBytes, KIND_LABELS } from './ArtifactPreview.tsx';

function useSavedImages(ids: string[]) {
  const connected = connectionState.value === 'connected';
  const key = JSON.stringify(ids);
  const [urls, setUrls] = useState<Map<string, string>>();
  useEffect(() => {
    setUrls(undefined);
    if (!connected || !ids.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    const loaded = new Map<string, string>();
    void connectionManager
      .getHub()
      .then(async (hub) => {
        if (signal.aborted) return;
        await Promise.allSettled(
          ids.map(async (id) => {
            const preview = await readArtifactPreview(hub, id, signal);
            if (signal.aborted || preview.state !== 'ready' || !preview.image) return;
            const image = new Image();
            const url = URL.createObjectURL(preview.image);
            try {
              image.src = url;
              await image.decode();
              if (!signal.aborted) loaded.set(id, url);
            } finally {
              if (!loaded.has(id)) URL.revokeObjectURL(url);
            }
          })
        );
        if (!signal.aborted) setUrls(loaded);
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      loaded.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [connected, key]);
  return connected ? urls : undefined;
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
  const urls = useSavedImages([...new Set(images.map((item) => item.artifactId))]);
  if (!artifacts?.length) return null;
  const photos = images.flatMap(({ artifactId, title }) => {
    const src = urls?.get(artifactId);
    return src ? [{ src, label: title }] : [];
  });
  const rows = artifacts.filter(
    (item) => 'type' in item || item.kind !== 'image' || !urls?.has(item.artifactId)
  );
  return (
    <ul aria-label={t('artifact.attached')} class="mt-3 flex flex-col items-stretch gap-1.5">
      {photos.length > 0 && (
        <li class="flex flex-wrap gap-2">
          {photos.map(({ src, label }, index) => (
            <figure key={index} class="w-32 max-w-full">
              <PhotoThumbnail
                src={src}
                label={label}
                photos={photos}
                showLabels
                startIndex={index}
                style={{ width: '8rem', height: '6rem' }}
              />
              <figcaption class="break-words text-center text-sm">{label}</figcaption>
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
