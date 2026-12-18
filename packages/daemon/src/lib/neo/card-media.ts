import type { MediaDisplay, MediaItem, MediaMeta } from '@hyperneo/shared/types/media-present';
import { mediaPresent } from '@hyperneo/shared/types/media-present';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';

export const MediaFields = {
  media: z.array(z.custom<MediaItem>()).optional(),
  display: z.custom<MediaDisplay['display']>().optional(),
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
