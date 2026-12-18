import type { MediaDisplay, MediaItem, MediaMeta } from '@hyperneo/shared/types/media-present';
import { mediaPresent } from '@hyperneo/shared/types/media-present';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';

const MediaBase = {
  id: z.string(),
  kind: z.enum(['image', 'video']),
  caption: z.string().nullable(),
  source: z.string(),
  byteLength: z.number().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  thumbnail: z.object({ mediaType: z.string(), data: z.string() }).nullable(),
};

const MediaItemSchema: z.ZodType<MediaItem> = z.union([
  z.object({
    ...MediaBase,
    availability: z.enum(['unchecked', 'available']),
    reason: z.null(),
  }),
  z.object({ ...MediaBase, availability: z.literal('unavailable'), reason: z.string() }),
]);

export const MediaFields = {
  media: z.array(MediaItemSchema).optional(),
  display: z.record(z.string(), z.string().optional()).optional(),
};

type Artifacts = NeoQuestion['artifacts'];

const QUESTION_FIELDS = ['text', 'document'] as const;
const TODO_FIELDS = [
  'title',
  'doneWhen',
  'instruction',
  'report',
  'evidence',
  'blockedReason',
  'nextAction',
] as const;

function savedImages(artifacts: Artifacts): MediaMeta[] {
  return (artifacts ?? []).flatMap((ref) =>
    'kind' in ref && ref.kind === 'image'
      ? [
          {
            origin: 'attachment' as const,
            slot: ref.artifactId,
            refusal: null,
            kind: 'image' as const,
            caption: ref.title,
            source: ref.artifactId,
            byteLength: ref.byteLength,
            width: null,
            height: null,
            thumbnail: null,
          },
        ]
      : []
  );
}

export function neoCardMedia(
  card: Record<string, unknown>,
  names: readonly string[],
  artifacts: Artifacts
): Partial<MediaDisplay> {
  const fields: Record<string, string> = {};
  for (const name of names) {
    const value = card[name];
    if (typeof value === 'string' && value) fields[name] = value;
  }
  const { display, media } = mediaPresent({
    fields,
    media: savedImages(artifacts),
  });
  return media.length ? { media, display } : {};
}

function present<T extends NeoQuestion | NeoTodo>(
  card: T,
  names: readonly string[],
  artifacts: Artifacts
): T {
  const { media: _media, display: _display, ...rest } = card;
  return { ...rest, ...neoCardMedia(rest, names, artifacts) } as T;
}

export const presentNeoQuestionMedia = <T extends NeoQuestion>(question: T): T =>
  present(question, QUESTION_FIELDS, question.artifacts);

export const presentNeoTodoMedia = <T extends NeoTodo>(todo: T): T =>
  present(todo, TODO_FIELDS, todo.artifacts);
