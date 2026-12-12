import type { MessageHub } from '@hyperneo/shared';
import { VIDEO_MAX_BYTES } from '@hyperneo/shared/types/video-container';
import { signal } from '@preact/signals';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { ArtifactPreviewTarget } from './artifact-preview-store.ts';
import { prepareVideoBlob } from './artifact-video-client.ts';
import { createDeferred } from './timeout.ts';
import { connectionState } from './state.ts';
import { invokeOperation } from './operations.ts';

type Reference = Extract<ArtifactPreviewTarget, { kind: 'reference' }>;
type Chunk = {
  accepted: true;
  path?: string;
  kind: 'text' | 'markdown' | 'html' | 'image' | 'video';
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

function metadataInput(target: Reference) {
  return {
    sourceMessageOrCard: target.source,
    reference: target.reference,
    offset: 0,
    maxBytes: 0,
  };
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
    if ((error as { code?: string })?.code === 'INVALID_PARAMS' && /maxBytes/i.test(String(error)))
      return 'old_daemon';
    return { reason: 'unavailable' };
  }
}

const checkLiveFile = (superpipe({})('check-live-file') as PipelineAPI)
  .input(['hub', 'target'])
  .pipe(metadataInput, 'target', 'input')
  .pipe(requestMetadata, ['hub', 'input'], 'check')
  .endAsync('check') as (hub: MessageHub, target: Reference) => Promise<LiveFileCheck>;

const waiting = new Map<AbortSignal, (admitted: boolean) => void>();
let active = 0;
async function limitedCheck(
  hub: MessageHub,
  target: Reference,
  signal: AbortSignal
): Promise<LiveFileCheck> {
  if (active === 4) {
    const admitted = await new Promise<boolean>((resolve) => waiting.set(signal, resolve));
    if (!admitted) return { reason: 'unavailable' };
  } else active++;
  const disconnected = createDeferred<LiveFileCheck>();
  const unsubscribe = connectionState.subscribe((state) => {
    if (state !== 'connected') disconnected.resolve({ reason: 'unavailable' });
  });
  try {
    if (signal.aborted || connectionState.peek() !== 'connected') return { reason: 'unavailable' };
    return await Promise.race([checkLiveFile(hub, target), disconnected.promise]);
  } finally {
    unsubscribe();
    const next = waiting.entries().next().value;
    if (next) {
      waiting.delete(next[0]);
      next[1](true);
    } else active--;
  }
}

function createCheck(hub: MessageHub, target: Reference) {
  const lifetime = new AbortController();
  const thumbnail = signal<string>();
  let picture: { version: string; bytes: Promise<Loaded> } | undefined;
  function clearPicture() {
    picture = undefined;
    const url = thumbnail.peek();
    if (url) URL.revokeObjectURL(url);
    thumbnail.value = undefined;
  }
  function cancel() {
    clearPicture();
    lifetime.abort();
    waiting.get(lifetime.signal)?.(false);
    waiting.delete(lifetime.signal);
  }
  const state = signal<LiveFileCheck | 'pending'>('pending');
  let checking: Promise<LiveFileCheck> | undefined;
  function refresh() {
    if (checking) return checking;
    state.value = 'pending';
    checking = limitedCheck(hub, target, lifetime.signal).then((result) => {
      checking = undefined;
      if (lifetime.signal.aborted) return result;
      const image =
        typeof result === 'object' &&
        'ready' in result &&
        result.kind === 'image' &&
        result.byteLength <= 4 * 1024 * 1024
          ? result
          : undefined;
      if (picture?.version !== image?.version) clearPicture();
      if (image && !picture) {
        const bytes = readFileBytes(hub, target, lifetime.signal, { expected: image });
        picture = { version: image.version, bytes };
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
function checkKey({ source, reference }: Reference) {
  return JSON.stringify([source.kind, source.id, source.revisionId, reference]);
}

export function watchLiveFile(hub: MessageHub, target: Reference) {
  const entries = checks.get(hub) ?? new Map<string, ReturnType<typeof createCheck>>();
  checks.set(hub, entries);
  const key = checkKey(target);
  const entry = entries.get(key) ?? createCheck(hub, target);
  entries.set(key, entry);
  if (entry.users++ === 0) void entry.refresh();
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
            sourceMessageOrCard: target.source,
            reference: target.reference,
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
      chunk.kind === 'video'
        ? VIDEO_MAX_BYTES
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

const readFileBytes = (superpipe({})('read-live-file-bytes') as PipelineAPI)
  .input(['hub', 'target', 'signal', 'plan'])
  .pipe(collect, ['hub', 'target', 'signal', 'plan'], 'loaded')
  .endAsync('loaded') as typeof collect;

async function present({ first, blob }: Awaited<ReturnType<typeof collect>>, target: Reference) {
  if (first.kind === 'video') {
    const prepared = await prepareVideoBlob(blob, first.path ?? target.reference);
    if ('reason' in prepared) throw new Error(prepared.reason);
    blob = prepared.value;
  }
  const text = first.kind === 'image' || first.kind === 'video' ? '' : await blob.text();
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
  signal: AbortSignal
): Promise<LoadPlan> {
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

export const readLiveFile = (superpipe({})('read-live-file-preview') as PipelineAPI)
  .input(['hub', 'target', 'signal'])
  .pipe(planPreview, ['hub', 'target', 'signal'], 'plan')
  .pipe(readFileBytes, ['hub', 'target', 'signal', 'plan'], 'loaded')
  .pipe(present, ['loaded', 'target'], 'file')
  .endAsync('file') as (
  hub: MessageHub,
  target: Reference,
  signal: AbortSignal
) => ReturnType<typeof present>;
