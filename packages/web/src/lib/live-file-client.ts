import type { MessageHub } from '@hyperneo/shared';
import { ARTIFACT_DEFAULT_LIMITS } from '@hyperneo/shared/types/artifact-file';
import {
  audioExtension,
  matchingLiveMediaType,
  VIDEO_HEADER_BYTES,
  VIDEO_MAX_BYTES,
} from '@hyperneo/shared/types/video-container';
import { signal } from '@preact/signals';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { ArtifactPreviewTarget } from './artifact-preview-store.ts';
import { prepareVideoBlob } from './artifact-video-client.ts';
import type { GalleryPhoto } from '../components/PhotoLightbox.tsx';
import { createDeferred } from './timeout.ts';
import { connectionState } from './state.ts';
import { invokeOperation } from './operations.ts';

type Reference = Extract<ArtifactPreviewTarget, { kind: 'reference' }> & { mediaId?: string };
type Chunk = {
  accepted: true;
  path?: string;
  kind: 'text' | 'markdown' | 'html' | 'image' | 'audio' | 'video';
  data: string;
  version: string;
  byteLength: number;
  nextOffset: number;
  complete: boolean;
  mediaType?: string;
  scriptsRemoved?: boolean;
  links?: { text: string; href: string }[];
};

type Loaded = { first: Chunk; blob: Blob };
type LoadPlan = { bytes?: Promise<Loaded>; expected?: Metadata };

type Metadata = Pick<Chunk, 'kind' | 'mediaType' | 'byteLength' | 'version'> & {
  width?: number;
  height?: number;
};
export type LiveFileCheck = ({ ready: true } & Metadata) | { reason: string } | 'old_daemon';

function readyFile({ kind, version, byteLength, mediaType, width, height }: Metadata) {
  return { ready: true, kind, version, byteLength, mediaType, width, height } as const;
}

const readTarget = (target: Reference) => ({
  sourceMessageOrCard: target.source,
  ...(target.mediaId ? { mediaId: target.mediaId } : { reference: target.reference }),
});

function metadataInput(target: Reference) {
  return { ...readTarget(target), offset: 0, maxBytes: 0 };
}

async function requestMetadata(
  hub: MessageHub,
  input: ReturnType<typeof metadataInput>
): Promise<LiveFileCheck> {
  try {
    const result = await invokeOperation<
      ({ accepted: true } & Metadata) | { accepted: false; reason: string }
    >(hub, 'file.reference.read', input);
    if (!result.accepted) return { reason: result.reason };
    return readyFile(result);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === 'METHOD_NOT_FOUND') return { reason: code };
    if (code === 'INVALID_PARAMS' && /maxBytes/i.test(String(error))) return 'old_daemon';
    return { reason: 'unavailable' };
  }
}

const checkLiveFile = (superpipe({})('check-live-file') as PipelineAPI)
  .input(['hub', 'target'])
  .pipe(metadataInput, 'target', 'input')
  .pipe(requestMetadata, ['hub', 'input'], 'check')
  .endAsync('check') as (hub: MessageHub, target: Reference) => Promise<LiveFileCheck>;

const waiting = new Set<() => void>();
let active = 0;
export const THUMBNAIL_MAX_BYTES = 4 * 1024 * 1024;
export async function limitedRead<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (active === 4) {
    await new Promise<void>((resolve, reject) => {
      function admit() {
        signal.removeEventListener('abort', cancel);
        resolve();
      }
      function cancel() {
        waiting.delete(admit);
        reject(new Error('unavailable'));
      }
      waiting.add(admit);
      signal.addEventListener('abort', cancel, { once: true });
    });
  } else active++;
  const disconnected = createDeferred<never>();
  const unsubscribe = connectionState.subscribe((state) => {
    if (state !== 'connected') disconnected.reject(new Error('unavailable'));
  });
  try {
    if (connectionState.peek() !== 'connected') return await disconnected.promise;
    signal.throwIfAborted();
    return await Promise.race([read(), disconnected.promise]);
  } finally {
    unsubscribe();
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next();
    } else active--;
  }
}

function createCheck(hub: MessageHub, target: Reference) {
  const lifetime = new AbortController();
  const thumbnail = signal<string>();
  let picture: { version: string; bytes: Promise<Loaded>; controller: AbortController } | undefined;
  function clearPicture() {
    picture?.controller.abort();
    picture = undefined;
    const url = thumbnail.peek();
    if (url) URL.revokeObjectURL(url);
    thumbnail.value = undefined;
  }
  function cancel() {
    clearPicture();
    lifetime.abort();
  }
  const state = signal<LiveFileCheck | 'pending'>('pending');
  let checking: Promise<LiveFileCheck> | undefined;
  function refresh() {
    if (checking) return checking;
    if (!thumbnail.peek()) state.value = 'pending';
    checking = limitedRead(lifetime.signal, () => checkLiveFile(hub, target))
      .catch(() => ({ reason: 'unavailable' }) as const)
      .then((result) => {
        checking = undefined;
        if (lifetime.signal.aborted) return result;
        const image =
          typeof result === 'object' &&
          'ready' in result &&
          result.kind === 'image' &&
          result.byteLength <= THUMBNAIL_MAX_BYTES
            ? result
            : undefined;
        if (picture?.version !== image?.version) clearPicture();
        if (image && !picture) {
          const controller = new AbortController();
          const bytes = limitedRead(controller.signal, () =>
            readFileBytes(hub, target, controller.signal, image)
          );
          picture = { version: image.version, bytes, controller };
          void bytes
            .then(({ blob }) => {
              if (picture?.bytes === bytes) thumbnail.value = URL.createObjectURL(blob);
            })
            .catch((error: Error) => {
              if (picture?.bytes !== bytes) return;
              clearPicture();
              state.value = { reason: error.message };
            });
        }
        state.value = result;
        return result;
      });
    return checking;
  }
  return { state, refresh, cancel, thumbnail, bytes: () => picture?.bytes, users: 0 };
}

const checks = new WeakMap<MessageHub, Map<string, ReturnType<typeof createCheck>>>();
function checkKey({ source, reference, mediaId }: Reference) {
  return JSON.stringify([source.kind, source.id, source.revisionId, reference, mediaId]);
}

export function watchLiveFile(hub: MessageHub, target: Reference, checkOnMount = true) {
  const entries = checks.get(hub) ?? new Map<string, ReturnType<typeof createCheck>>();
  checks.set(hub, entries);
  const key = checkKey(target);
  const entry = entries.get(key) ?? createCheck(hub, target);
  entries.set(key, entry);
  entry.users++;
  if (checkOnMount && entry.state.peek() === 'pending') void entry.refresh();
  return {
    state: entry.state,
    thumbnail: entry.thumbnail,
    refresh: entry.refresh,
    release() {
      if (--entry.users === 0) {
        entry.cancel();
        entries.delete(key);
      }
    },
  };
}

export function galleryPage(
  hub: MessageHub,
  target: Reference,
  label: string,
  kind: 'image' | 'video' = 'image'
): Extract<GalleryPhoto, { load: unknown }> {
  return {
    label,
    kind,
    source: target.reference,
    load: (signal) => loadGalleryPicture(hub, target, signal, kind),
  };
}

async function loadGalleryPicture(
  hub: MessageHub,
  target: Reference,
  signal: AbortSignal,
  kind: 'image' | 'video'
) {
  signal.throwIfAborted();
  let watch: ReturnType<typeof watchLiveFile> | undefined = watchLiveFile(hub, target);
  function release() {
    watch?.release();
    watch = undefined;
  }
  signal.addEventListener('abort', release, { once: true });
  try {
    const check = await watch.refresh();
    signal.throwIfAborted();
    if (typeof check === 'object' && 'reason' in check) throw new Error(check.reason);
    if (typeof check !== 'object' || !('ready' in check) || check.kind !== kind)
      throw new Error('unavailable');
    const cached = checks.get(hub)?.get(checkKey(target))?.bytes();
    const result = await (cached ?? readFileBytes(hub, target, signal, check));
    signal.throwIfAborted();
    if (kind === 'image') return result.blob;
    const prepared = await prepareVideoBlob(result.blob, target.reference);
    if ('reason' in prepared) throw new Error(prepared.reason);
    return prepared.value;
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}

const openedChecks = new WeakMap<Reference, LiveFileCheck>();

export async function refreshFileCheck(hub: MessageHub, target: Reference) {
  const entry = watchLiveFile(hub, target);
  try {
    return await entry.refresh();
  } finally {
    entry.release();
  }
}

export async function checkFileLink(hub: MessageHub, target: Reference) {
  openedChecks.set(target, await refreshFileCheck(hub, target));
}

export function previewFileCheck(hub: MessageHub, target: Reference) {
  const opened = openedChecks.get(target);
  openedChecks.delete(target);
  return opened ?? checks.get(hub)?.get(checkKey(target))?.state.peek();
}

export const isLiveReference = (
  target: ArtifactPreviewTarget
): target is Reference & { file?: never } =>
  target.kind === 'reference' && !target.file && !/^https?:\/\//i.test(target.reference);

async function collect(
  hub: MessageHub,
  target: Reference,
  signal: AbortSignal,
  { expected, bytes }: LoadPlan
): Promise<Loaded> {
  if (bytes) return bytes;
  const watched = !expected && !target.handoff && checks.get(hub)?.get(checkKey(target));
  function updateRow(result: LiveFileCheck) {
    if (watched && watched.state.peek() !== 'old_daemon' && watched.state.peek() !== 'pending')
      watched.state.value = result;
  }
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let first: Chunk | undefined;
  let offset = 0;
  for (;;) {
    signal.throwIfAborted();
    if (target.handoff && !['question', 'publication'].includes(target.source.kind))
      throw new Error('forbidden');
    const chunk = await invokeOperation<Chunk | { accepted: false; reason: string }>(
      hub,
      target.handoff ? 'file.handoff.read' : 'file.reference.read',
      target.handoff
        ? {
            source: { kind: target.source.kind, id: target.source.id },
            reference: target.handoff,
            offset,
            maxBytes: 262144,
            version: first?.version,
          }
        : {
            ...readTarget(target),
            offset,
            maxBytes: 262144,
            version: first?.version ?? expected?.version,
          }
    );
    signal.throwIfAborted();
    if (!chunk.accepted) {
      updateRow({ reason: chunk.reason });
      throw new Error(chunk.reason);
    }
    if (target.handoff && chunk.path !== undefined) throw new Error('file_changed');
    if (
      expected &&
      (chunk.version !== expected.version ||
        chunk.kind !== expected.kind ||
        chunk.byteLength !== expected.byteLength)
    )
      throw new Error('file_changed');
    const bytes = Uint8Array.from(atob(chunk.data), (char) => char.charCodeAt(0));
    const limit =
      chunk.kind === 'video' && !audioExtension(chunk.path ?? target.reference)
        ? VIDEO_MAX_BYTES
        : chunk.kind === 'audio' || chunk.kind === 'video'
          ? ARTIFACT_DEFAULT_LIMITS.artifactBytes
          : chunk.kind === 'image'
            ? 32 * 1024 * 1024
            : 2 * 1024 * 1024;
    if (chunk.byteLength > limit) throw new Error('size_limit');
    if (
      (first &&
        (chunk.version !== first.version ||
          chunk.path !== first.path ||
          chunk.kind !== first.kind ||
          chunk.mediaType !== first.mediaType ||
          chunk.byteLength !== first.byteLength)) ||
      bytes.length > 262144 ||
      chunk.nextOffset !== offset + bytes.length ||
      chunk.nextOffset > chunk.byteLength ||
      chunk.complete !== (chunk.nextOffset === chunk.byteLength) ||
      (!bytes.length && !chunk.complete)
    )
      throw new Error('file_changed');
    first ??= chunk;
    parts.push(bytes);
    if (chunk.complete) {
      updateRow(readyFile(first));
      return {
        first,
        blob: new Blob(parts, {
          type: chunk.mediaType ?? (chunk.kind === 'html' ? 'text/html' : 'text/plain'),
        }),
      };
    }
    offset = chunk.nextOffset;
  }
}

async function present({ first, blob }: Awaited<ReturnType<typeof collect>>, target: Reference) {
  if (first.kind === 'audio' || first.kind === 'video') {
    const header = new Uint8Array(await blob.slice(0, VIDEO_HEADER_BYTES).arrayBuffer());
    const type = matchingLiveMediaType(header, first.path ?? target.reference);
    if (!type || !type.startsWith(first.kind + '/')) throw new Error('unsupported_type');
    blob = blob.slice(0, blob.size, type);
  }
  const text = ['image', 'audio', 'video'].includes(first.kind) ? '' : await blob.text();
  return {
    path: first.path,
    kind: first.kind,
    blob,
    text,
    html: {
      document: text,
      scriptsRemoved: first.scriptsRemoved ?? false,
      links: first.links ?? [],
    },
  };
}

async function planPreview(
  hub: MessageHub,
  target: Reference,
  signal: AbortSignal,
  expected: Metadata | undefined
): Promise<LoadPlan> {
  if (expected) return { expected };
  const watched = !target.handoff && checks.get(hub)?.get(checkKey(target));
  if (watched && watched.bytes()) {
    const check = await watched.refresh();
    signal.throwIfAborted();
    if (typeof check === 'object' && 'reason' in check) throw new Error(check.reason);
    const bytes = watched.bytes();
    if (bytes) return { bytes };
    if (check !== 'old_daemon') return { expected: check };
  }
  return {};
}

const readFileBytes = (superpipe({})('read-live-file-preview') as PipelineAPI)
  .input(['hub', 'target', 'signal', 'expected'])
  .pipe(planPreview, ['hub', 'target', 'signal', 'expected'], 'plan')
  .pipe(collect, ['hub', 'target', 'signal', 'plan'], 'loaded')
  .endAsync('loaded') as (
  hub: MessageHub,
  target: Reference,
  signal: AbortSignal,
  expected: Metadata | undefined
) => Promise<Loaded>;

export async function readLiveFile(hub: MessageHub, target: Reference, signal: AbortSignal) {
  signal.throwIfAborted();
  let watch =
    !target.handoff && checks.get(hub)?.has(checkKey(target))
      ? watchLiveFile(hub, target)
      : undefined;
  function release() {
    watch?.release();
    watch = undefined;
  }
  signal.addEventListener('abort', release, { once: true });
  try {
    return present(await readFileBytes(hub, target, signal, undefined), target);
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}
