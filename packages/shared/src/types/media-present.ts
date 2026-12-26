import superpipe, { type PipelineAPI } from 'superpipe';
import { previewLinkedReferenceSpans } from './artifact-reference.ts';

export type MediaItem = {
  id: string;
  kind: 'image' | 'video';
  caption: string | null;
  source: string;
  byteLength: number | null;
  width: number | null;
  height: number | null;
  thumbnail: { mediaType: string; data: string } | null;
} & (
  | { availability: 'unchecked' | 'available'; reason: null }
  | { availability: 'unavailable'; reason: string }
);

export type MediaDisplay = {
  display: Partial<Record<string, string>>;
  media: MediaItem[];
};

export type MediaMeta = Omit<MediaItem, 'id' | 'availability' | 'reason'> & {
  origin: 'sent' | 'attachment';
  slot: string;
  refusal: string | null;
};

export type MediaPresentInput = { fields: Record<string, string>; media: MediaMeta[] };

type Mention = { field: string; start: number; end: number; item: MediaItem };

const VIDEO = /\.(?:mp4|mov|m4v|webm)$/i;
const IMAGE = /\.(?:png|jpe?g|webp|gif|svg)$/i;
const NAMES_MEDIA = /\.(?:mp4|mov|m4v|webm|png|jpe?g|webp|gif|svg)/i;

const MARKUP = /!?\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?[^)]*\)|<img\b[^>]*?\bsrc=(["'])(.*?)\3[^>]*>/gi;
const FENCE =
  /(?:^|\n)[ ]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ ]{0,3}\1[`~]*[ \t]*(?=\n|$)|$)|(?:^|\n[ \t]*\n)(?:(?: {4}|\t)[^\n]*(?:\n|$))+/g;

const isMedia = (url: string) => IMAGE.test(url) || VIDEO.test(url);

function markupMention(url: string, caption: string): MediaItem | null {
  if (!isMedia(url)) return null;
  const item = textItem(url);
  const named = { ...item, caption: caption || null };
  if (/^https?:\/\//i.test(url))
    return { ...named, id: `ext:${url}`, availability: 'unavailable', reason: 'external_link' };
  return /^(?:\/|~\/|file:)/.test(url) ? named : null;
}

export function collectMedia({ fields, media }: MediaPresentInput) {
  const mentions: Mention[] = [];
  for (const [field, text] of Object.entries(fields)) {
    if (!NAMES_MEDIA.test(text)) continue;
    const fences = [...text.matchAll(FENCE)].map((m) => [m.index, m.index + m[0].length]);
    const fenced = (at: number) => fences.some(([from, to]) => at >= from && at < to);
    const found: Mention[] = [];
    for (const m of text.matchAll(MARKUP)) {
      const item =
        fenced(m.index) || fenced(m.index + m[0].length - 1)
          ? null
          : markupMention(m[2] ?? m[4], m[1] ?? '');
      if (item) found.push({ field, start: m.index, end: m.index + m[0].length, item });
    }
    for (const span of previewLinkedReferenceSpans(text))
      if (
        isMedia(span.reference) &&
        !fenced(span.start) &&
        !found.some((f) => span.start >= f.start && span.end <= f.end)
      )
        found.push({ field, start: span.start, end: span.end, item: textItem(span.reference) });
    mentions.push(...found.sort((a, b) => a.start - b.start));
  }
  return { sent: media, mentions };
}

const textItem = (source: string): MediaItem => ({
  id: `ref:${source}`,
  kind: VIDEO.test(source) ? 'video' : 'image',
  caption: null,
  source,
  byteLength: null,
  width: null,
  height: null,
  thumbnail: null,
  availability: 'unchecked',
  reason: null,
});

export function normalizeMedia({ sent, mentions }: ReturnType<typeof collectMedia>) {
  const items = sent.map(
    ({ origin, slot, refusal, ...meta }): MediaItem => ({
      ...meta,
      id: `${origin === 'sent' ? 'slot' : 'saved'}:${slot}`,
      ...(refusal
        ? { availability: 'unavailable', reason: refusal }
        : { availability: 'unchecked', reason: null }),
    })
  );
  return { items, mentions };
}

export function orderMedia({ items, mentions }: ReturnType<typeof normalizeMedia>) {
  const list = new Map<string, MediaItem>();
  const sentItems = items.filter((i) => i.id.startsWith('slot:'));
  const saved = items.filter((i) => i.id.startsWith('saved:'));
  for (const item of [...sentItems, ...mentions.map((m) => m.item), ...saved])
    if (!list.has(item.id)) list.set(item.id, item);
  return { media: [...list.values()], mentions };
}

function label(item: MediaItem, media: MediaItem[]): string {
  if (item.caption) return item.caption;
  const same = media.filter((m) => m.kind === item.kind);
  return `${item.kind === 'video' ? 'Video' : 'Image'} ${same.indexOf(media.find((m) => m.id === item.id)!) + 1}`;
}

export function presentMedia(
  { media, mentions }: ReturnType<typeof orderMedia>,
  { fields }: MediaPresentInput
): MediaDisplay {
  const display: Partial<Record<string, string>> = {};
  for (const field of new Set(mentions.map((m) => m.field))) {
    let text = fields[field];
    for (const m of mentions.filter((x) => x.field === field).sort((a, b) => b.start - a.start)) {
      const before = text.lastIndexOf('\n', m.start - 1) + 1;
      const nl = text.indexOf('\n', m.end);
      const after = nl === -1 ? text.length : nl;
      const standalone = !text.slice(before, m.start).trim() && !text.slice(m.end, after).trim();
      text = standalone
        ? text.slice(0, before) + text.slice(after)
        : text.slice(0, m.start) + label(m.item, media) + text.slice(m.end);
    }
    display[field] = text.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
  }
  return { display, media };
}

export const mediaPresentPipeline = (superpipe({})('media.present') as PipelineAPI)
  .input(['input'])
  .pipe(collectMedia, 'input', 'collected')
  .pipe(normalizeMedia, 'collected', 'normalized')
  .pipe(orderMedia, 'normalized', 'ordered')
  .pipe(presentMedia, ['ordered', 'input'], 'presented')
  .end('presented') as (input: MediaPresentInput) => MediaDisplay;

export const mediaPresent = mediaPresentPipeline;
