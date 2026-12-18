import { mediaPresent, type MediaMeta } from '@hyperneo/shared/types/media-present';
import { z } from 'zod';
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

export function askMediaInput(ask: NeoConversationAskPageItem) {
  const fields: Record<string, string> = {};
  const media: MediaMeta[] = [];
  ask.content.forEach((block, index) => {
    if (block.type === 'text' && block.text) fields[`content.${index}`] = block.text;
    if (block.type === 'image_ref')
      media.push(
        meta('image', block.imageId, `Photo ${media.length + 1}`, 'sent', {
          byteLength: block.bytes,
          width: block.width,
          height: block.height,
          thumbnail: block.thumbnail,
        })
      );
  });
  for (const video of ask.videoAttachments ?? [])
    media.push(
      meta('video', `video:${video.artifactId}`, video.displayName, 'sent', {
        refusal: video.state === 'available' ? null : 'unavailable',
      })
    );
  return { fields, media };
}

export function presentAskMedia(ask: NeoConversationAskPageItem): NeoConversationAskPageItem {
  return { ...ask, ...mediaPresent(askMediaInput(ask)) };
}

type Textual = Pick<NeoPublicationRevision, 'shortText' | 'fullText'>;

export function publicationMediaInput(text: Textual, artifacts: NeoPublication['artifacts'] = []) {
  const fields: Record<string, string> = { fullText: text.fullText };
  if (text.shortText) fields.shortText = text.shortText;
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
