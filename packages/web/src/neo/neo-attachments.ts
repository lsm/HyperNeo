import { signal } from '@preact/signals';
import type { MessageImage } from '@hyperneo/shared';
import { generateUUID } from '@hyperneo/shared';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  VIDEO_MAX_BYTES,
  VIDEO_HEADER_BYTES,
  videoContainerType,
} from '@hyperneo/shared/types/video-container';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  fileToBase64,
  isAnimatedImage,
  isOverImageLimit,
  shrinkImage,
  validateImageFile,
  validateImageType,
} from '../lib/file-utils.ts';
import type { NeoVideo } from './neo-intake.ts';

export type NeoAttachment = { id: string; name: string; size: number } & (
  | { kind: 'image'; image: MessageImage }
  | { kind: 'text'; text: string }
  | { kind: 'video'; video: NeoVideo; uploaded: number }
);
const drafts = signal<Record<string, { files: NeoAttachment[]; reading: number }>>({});
const uploads = new Map<string, XMLHttpRequest>();
export const NEO_FILE_ACCEPT =
  'image/png,image/jpeg,image/gif,image/webp,text/*,.md,.txt,.csv,.json,.yaml,.yml,.js,.jsx,.ts,.tsx,.py,.html,.css,.xml,.log,.sh,.sql';
export const NEO_VIDEO_ACCEPT = `${NEO_FILE_ACCEPT},video/mp4,video/quicktime,.mp4,.mov`;
const isVideo = (file: File) => file.type.startsWith('video/') || /\.(mp4|mov)$/i.test(file.name);

function admitFile(file: File, videos = false): { value: File } | { reason: string } {
  if (videos && isVideo(file))
    return file.size > 0 && file.size <= VIDEO_MAX_BYTES
      ? { value: file }
      : { reason: 'Videos must be non-empty and at most 100 MiB.' };
  if (file.type.startsWith('image/')) {
    const error = isOverImageLimit(file) ? validateImageType(file) : validateImageFile(file);
    return error ? { reason: error } : { value: file };
  }
  if (
    !file.type.startsWith('text/') &&
    !/\.(md|txt|csv|json|ya?ml|[cm]?[jt]sx?|py|html|css|xml|log|sh|sql)$/i.test(file.name)
  )
    return {
      reason:
        'Use a photo or a text file (Markdown, CSV, JSON or code). PDF, Office and other binary files are not supported yet.',
    };
  if (!file.size || file.size > 128 * 1024)
    return { reason: 'Text files must be non-empty and under 128 KB.' };
  return { value: file };
}

async function readVideo(file: File): Promise<{ value: NeoAttachment } | { reason: string }> {
  const head = new Uint8Array(await file.slice(0, VIDEO_HEADER_BYTES).arrayBuffer());
  const media_type = videoContainerType(head);
  if (!media_type) return { reason: 'Use an MP4 or MOV video.' };
  const hash = sha256.create();
  for (let start = 0; start < file.size; start += 4 * 1024 * 1024)
    hash.update(new Uint8Array(await file.slice(start, start + 4 * 1024 * 1024).arrayBuffer()));
  const name =
    file.name
      .replace(/[/\\\p{Cc}]/gu, '_')
      .trim()
      .slice(0, 200) || 'video';
  const video = { name, size: file.size, media_type, sha256: bytesToHex(hash.digest()) };
  return {
    value: { id: generateUUID(), name, size: file.size, kind: 'video', video, uploaded: 0 },
  };
}

async function readFile(
  file: File,
  videos = false
): Promise<{ value: NeoAttachment } | { reason: string }> {
  if (videos && isVideo(file)) return readVideo(file);
  const base = { id: generateUUID(), name: file.name, size: file.size };
  if (file.type.startsWith('image/')) {
    const over = isOverImageLimit(file);
    if (over && (await isAnimatedImage(file)))
      throw new Error(
        `${file.name} is an animated image over the size limit and cannot be shrunk without losing the animation. Attach a smaller file or a still screenshot.`
      );
    const image = over ? await shrinkImage(file) : file;
    if (!image)
      throw new Error(
        `${file.name} is too large to send and could not be made smaller. Attach a smaller image or crop the screenshot.`
      );
    return {
      value: {
        ...base,
        size: image.size,
        kind: 'image',
        image: {
          data: await fileToBase64(image),
          media_type: image.type as MessageImage['media_type'],
        },
      },
    };
  }
  const text = await file.text();
  if (text.includes('\0') || text.includes('\uFFFD'))
    throw new Error('This file is not readable UTF-8 text.');
  return { value: { ...base, kind: 'text', text } };
}

export const readNeoAttachment = (superpipe({})('neo-read-attachment') as PipelineAPI)
  .input(['file', 'videos'])
  .pipe(admitFile, ['file', 'videos'], 'result:attachment')
  .pipe(readFile, ['attachment', 'videos'], 'result:attachment')
  .endAsync('attachment') as (file: File, videos?: boolean) => Promise<NeoAttachment | string>;

function uploadVideo(
  id: string,
  file: File,
  video: NeoVideo,
  onProgress: (loaded: number) => void
): Promise<string | null> {
  return new Promise((resolve) => {
    const request = new XMLHttpRequest();
    uploads.set(id, request);
    request.open('PUT', `/api/attachments/${video.sha256}`);
    request.setRequestHeader('Content-Type', video.media_type);
    request.upload.onprogress = (event) => onProgress(Math.min(event.loaded, video.size - 1));
    request.onload = () =>
      resolve(
        request.status === 204 ? null : request.responseText || 'Could not upload the video.'
      );
    request.onerror = () => resolve('Could not upload the video.');
    request.onabort = () => resolve(null);
    request.onloadend = () => uploads.delete(id);
    request.send(file);
  });
}

export function attachmentDocuments(files: NeoAttachment[]): string[] {
  return files.flatMap((file) => {
    if (file.kind !== 'text') return [];
    const fence = '`'.repeat(
      Math.max(3, ...(file.text.match(/`+/g) ?? []).map((run) => run.length + 1))
    );
    const name = file.name.replace(/[\r\n]/g, ' ').replace(/([\\`*_{}[\]<>])/g, '\\$1');
    return [`### Attached file: ${name}\n\n${fence}text\n${file.text}\n${fence}`];
  });
}

export type NeoSentFile = { name: string; text: string };

export function neoSplitSentMessage(text: string): { words: string; files: NeoSentFile[] } {
  const whole = { words: text, files: [] };
  const marker = '### Attached file: ';
  const boundary = text.indexOf(`\n\n${marker}`);
  const start = text.startsWith(marker) ? 0 : boundary < 0 ? -1 : boundary + 2;
  if (start < 0) return whole;
  const files: NeoSentFile[] = [];
  let rest = text.slice(start);
  while (rest) {
    const head = /^### Attached file: (.*)\n\n(`{3,})text\n/.exec(rest);
    if (!head) return whole;
    const body = rest.slice(head[0].length);
    const close = `\n${head[2]}`;
    let end = body.indexOf(close);
    while (end >= 0) {
      const after = end + close.length;
      if (after === body.length || body.startsWith(`\n\n${marker}`, after)) break;
      end = body.indexOf(close, end + close.length);
    }
    if (end < 0) return whole;
    files.push({ name: head[1].replace(/\\([\\`*_{}[\]<>])/g, '$1'), text: body.slice(0, end) });
    rest = body.slice(end + close.length).replace(/^\n+/, '');
  }
  const words = text.slice(0, start).trim();
  return {
    words: words === 'Attached files' ? '' : words.replace(/\n\nAttached files$/, ''),
    files,
  };
}

export function neoSentWords(text: string, hasPhotos: boolean): string {
  return hasPhotos && text === 'Attached files' ? '' : text;
}

export function attachmentMessage(draft: string, files: NeoAttachment[]) {
  return [
    draft.trim() || (files.some((file) => file.kind !== 'video') ? 'Attached files' : ''),
    ...attachmentDocuments(files),
  ].join('\n\n');
}

export function restoreNeoImages(
  sessionId: string,
  images: readonly MessageImage[],
  videos: readonly NeoVideo[] = []
): boolean {
  if (!images.length && !videos.length) return true;
  const current = drafts.peek()[sessionId] ?? { files: [], reading: 0 };
  const size = [
    ...current.files.map((file) => (file.kind === 'image' ? file.image : null)),
    ...images,
  ].reduce((total, image) => total + (image?.data.length ?? 0), 0);
  if (current.files.length + images.length + videos.length > 6 || size > 8 * 1024 * 1024)
    return false;
  const restored = images.map(
    (image, index): NeoAttachment => ({
      id: generateUUID(),
      name: `Photo ${current.files.length + index + 1}`,
      size: Math.floor((image.data.length * 3) / 4),
      kind: 'image',
      image,
    })
  );
  const kept = videos.map(
    (video): NeoAttachment => ({
      id: generateUUID(),
      name: video.name,
      size: video.size,
      kind: 'video',
      video: { ...video },
      uploaded: video.size,
    })
  );
  drafts.value = {
    ...drafts.peek(),
    [sessionId]: { ...current, files: [...current.files, ...restored, ...kept] },
  };
  return true;
}

const inlineSize = (file: NeoAttachment) =>
  file.kind === 'image' ? file.image.data.length : file.kind === 'text' ? file.size : 0;

export function useNeoAttachments(sessionId: string | null) {
  const state = (sessionId && drafts.value[sessionId]) || { files: [], reading: 0 };
  function update(change: (current: typeof state) => typeof state) {
    if (!sessionId) return;
    drafts.value = {
      ...drafts.peek(),
      [sessionId]: change(drafts.peek()[sessionId] ?? { files: [], reading: 0 }),
    };
  }
  async function add(files: File[], onError: (message: string) => void, videos = false) {
    if (!sessionId) return;
    update((current) => ({ ...current, reading: current.reading + 1 }));
    try {
      for (const file of files.slice(0, 6)) {
        if ((drafts.peek()[sessionId]?.files.length ?? 0) >= 6) {
          onError('Attach up to 6 files at a time.');
          break;
        }
        try {
          const result = await readNeoAttachment(file, videos);
          if (typeof result === 'string') {
            onError(`${file.name}: ${result}`);
            continue;
          }
          const payloadSize = (drafts.peek()[sessionId]?.files ?? []).reduce(
            (size, item) => size + inlineSize(item),
            0
          );
          if (payloadSize + inlineSize(result) > 8 * 1024 * 1024) {
            onError('Attachments are too large together. Remove a file or use smaller photos.');
            continue;
          }
          update((current) => ({
            ...current,
            files: current.files.length < 6 ? [...current.files, result] : current.files,
          }));
          if (result.kind === 'video') {
            const progress = (uploaded: number) =>
              update((current) => ({
                ...current,
                files: current.files.map((item) =>
                  item.id === result.id ? { ...result, uploaded } : item
                ),
              }));
            void uploadVideo(result.id, file, result.video, progress).then((failure) => {
              if (!failure) return progress(result.size);
              remove([result.id]);
              onError(`${file.name}: ${failure}`);
            });
          }
        } catch (error) {
          onError(error instanceof Error ? error.message : `Could not read ${file.name}`);
        }
      }
      if (files.length > 6) onError('Attach up to 6 files at a time.');
    } finally {
      update((current) => ({ ...current, reading: current.reading - 1 }));
    }
  }
  function remove(ids: string[]) {
    for (const id of ids) uploads.get(id)?.abort();
    update((current) => ({
      ...current,
      files: current.files.filter((file) => !ids.includes(file.id)),
    }));
  }
  const uploading = state.files.some((file) => file.kind === 'video' && file.uploaded < file.size);
  return { ...state, uploading, add, remove };
}
