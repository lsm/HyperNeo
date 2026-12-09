import type { ArtifactFileMetadata } from '@hyperneo/shared/types/artifact-file';
import {
  matchingVideoType,
  UPLOADED_VIDEO_MAX_BYTES,
  VIDEO_HEADER_BYTES,
  VIDEO_MAX_BYTES,
} from '@hyperneo/shared/types/video-container';

export const artifactVideoLimit = (metadata: ArtifactFileMetadata) =>
  metadata.context.kind === 'message' ? UPLOADED_VIDEO_MAX_BYTES : VIDEO_MAX_BYTES;

export async function prepareVideoBlob(blob: Blob, path: string, limit = VIDEO_MAX_BYTES) {
  if (blob.size > limit) return { reason: 'size_limit' as const };
  const header = new Uint8Array(await blob.slice(0, VIDEO_HEADER_BYTES).arrayBuffer());
  const mediaType = matchingVideoType(header, path);
  return mediaType
    ? { value: blob.slice(0, blob.size, mediaType) }
    : { reason: 'unsupported_type' as const };
}
