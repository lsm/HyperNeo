import { mediaPresent, type MediaMeta } from '@hyperneo/shared/types/media-present';
import { z } from 'zod';
import { neoConversationImageId } from './conversation-page.ts';
import { splitStagedVideos, type StagedVideoFact } from './staged-video-projection.ts';
import type { NeoConversationAskPageItem } from '@hyperneo/shared/types/neo-conversation-ask';
import type {
  NeoPublication,
  NeoPublicationRevision,
} from '@hyperneo/shared/types/neo-publication';

const MediaItemBase = z.object({
  id: z.string(),
  kind: z.enum(['image', 'video']),
  caption: z.string().nullable(),
  source: z.string(),
  byteLength: z.number().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  thumbnail: z.object({ mediaType: z.string(), data: z.string() }).nullable(),
});

const MediaItemSchema = z.union([
  MediaItemBase.extend({ availability: z.enum(['unchecked', 'available']), reason: z.null() }),
  MediaItemBase.extend({ availability: z.literal('unavailable'), reason: z.string() }),
]);

export const MediaDisplayShape = {
  display: z.partialRecord(z.string(), z.string()).optional(),
  media: z.array(MediaItemSchema).optional(),
};

const meta = (
  kind: MediaMeta['kind'],
  slot: string,
  source: string,
  origin: MediaMeta['origin'],
  rest: Partial<MediaMeta> = {}
): MediaMeta => ({
  kind,
  caption: null,
  source,
  byteLength: null,
  width: null,
  height: null,
  thumbnail: null,
  origin,
  slot,
  refusal: null,
  ...rest,
});

const IMAGE_NAME = /\.(?:png|jpe?g|webp|gif|svg)$/i;
const VIDEO_NAME = /\.(?:mp4|mov|m4v|webm)$/i;

const videoMeta = (video: NonNullable<NeoConversationAskPageItem['videoAttachments']>[number]) =>
  meta('video', `video:${video.artifactId}`, video.displayName, 'sent', {
    refusal: video.state === 'available' ? null : 'unavailable',
  });

export function askMediaInput(
  ask: NeoConversationAskPageItem,
  videoAt: readonly number[] = [],
  from: readonly number[] = []
) {
  const fields: Record<string, string> = {};
  const media: MediaMeta[] = [];
  const videos = ask.videoAttachments ?? [];
  let placed = 0;
  const placeVideos = (index: number) => {
    while (placed < videoAt.length && videoAt[placed] <= index)
      media.push(videoMeta(videos[placed++]));
  };
  ask.content.forEach((block, index) => {
    placeVideos(index);
    if (block.type === 'text' && block.text) fields[`content.${index}`] = block.text;
    if (block.type === 'image' && block.source.type === 'base64')
      media.push(
        meta(
          'image',
          neoConversationImageId(ask.sequence, from[index] ?? index),
          `Photo ${media.filter((m) => m.kind === 'image').length + 1}`,
          'sent',
          {
            byteLength: Math.floor((block.source.data.length * 3) / 4),
          }
        )
      );
    if (block.type === 'image_ref')
      media.push(
        meta(
          'image',
          block.imageId,
          `Photo ${media.filter((m) => m.kind === 'image').length + 1}`,
          'sent',
          {
            byteLength: block.bytes,
            width: block.width,
            height: block.height,
            thumbnail: block.thumbnail,
          }
        )
      );
  });
  placeVideos(ask.content.length);
  for (const video of videos.slice(placed)) media.push(videoMeta(video));
  const cited = ask.previewContext;
  const citedKind =
    cited &&
    (VIDEO_NAME.test(cited.displayName)
      ? 'video'
      : IMAGE_NAME.test(cited.displayName)
        ? 'image'
        : null);
  if (cited && citedKind)
    media.push(
      meta(citedKind, `preview:${cited.artifactId}`, cited.displayName, 'attachment', {
        refusal: cited.state === 'available' ? null : 'unavailable',
      })
    );
  return { fields, media };
}

export function presentAskMedia(
  ask: NeoConversationAskPageItem,
  videoAt: readonly number[] = [],
  from: readonly number[] = []
): NeoConversationAskPageItem {
  return { ...ask, ...mediaPresent(askMediaInput(ask, videoAt, from)) };
}

export function presentStagedVideoMedia(
  ask: NeoConversationAskPageItem,
  videos: readonly StagedVideoFact[]
): NeoConversationAskPageItem {
  const split = splitStagedVideos(ask, videos);
  return presentAskMedia(split.ask, split.at, split.from);
}

type Textual = Pick<NeoPublicationRevision, 'shortText' | 'fullText'>;

export function publicationMediaInput(text: Textual, artifacts: NeoPublication['artifacts'] = []) {
  const fields: Record<string, string> = {};
  if (text.shortText) fields.shortText = text.shortText;
  fields.fullText = text.fullText;
  const media = artifacts.flatMap((artifact) => {
    const kind = 'kind' in artifact ? artifact.kind : null;
    return kind === 'image' || kind === 'video'
      ? [
          meta(kind, artifact.artifactId, 'title' in artifact ? artifact.title : '', 'attachment', {
            byteLength: artifact.byteLength,
          }),
        ]
      : [];
  });
  return { fields, media };
}

export function presentPublicationMedia(publication: NeoPublication): NeoPublication {
  return {
    ...publication,
    ...mediaPresent(publicationMediaInput(publication, publication.artifacts)),
    ...(publication.revisions && {
      revisions: publication.revisions.map((revision) => ({
        ...revision,
        ...mediaPresent(publicationMediaInput(revision)),
      })),
    }),
  };
}
