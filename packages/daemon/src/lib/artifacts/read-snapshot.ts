import { createHash } from 'node:crypto';
import { fstatSync, read, type BigIntStats } from 'node:fs';
import { promisify } from 'node:util';
import type { ArtifactReadResult } from '@hyperneo/shared/types/artifact-file';
import { UPLOADED_VIDEO_MAX_BYTES, VIDEO_MAX_BYTES } from '@hyperneo/shared/types/video-container';
import type { StoredArtifactFile } from '../../storage/repositories/artifact-file-read-repository.ts';
import { withStoredArtifactDescriptor } from '../runtime-artifact-open.ts';

const readDescriptor = promisify(read);
const verifiedUploads = new Map<string, string>();
const MAX_VERIFIED_UPLOADS = 128;
const stamp = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink, stat.mode].join(':');

async function readRange(fd: number, offset: number, chunk: Buffer) {
  for (let position = 0; position < chunk.length; ) {
    const { bytesRead } = await readDescriptor(
      fd,
      chunk,
      position,
      chunk.length - position,
      offset + position
    );
    if (!bytesRead) return false;
    position += bytesRead;
  }
  return true;
}

async function verifyAndRead(
  fd: number,
  length: number,
  expected: string,
  offset: number,
  chunk: Buffer
) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(256 * 1024);
  for (let position = 0; position < length; ) {
    const { bytesRead } = await readDescriptor(
      fd,
      buffer,
      0,
      Math.min(buffer.length, length - position),
      position
    );
    if (!bytesRead) return false;
    hash.update(buffer.subarray(0, bytesRead));
    const start = Math.max(offset, position);
    const end = Math.min(offset + chunk.length, position + bytesRead);
    if (end > start) buffer.copy(chunk, start - offset, start - position, end - position);
    position += bytesRead;
  }
  return hash.digest('hex') === expected;
}

export async function readArtifactChunk(
  root: string,
  row: StoredArtifactFile,
  offset: number,
  maxBytes: number
): Promise<ArtifactReadResult> {
  const unavailable = { accepted: false as const, reason: 'unavailable' as const };
  const result = await withStoredArtifactDescriptor(root, row.sha256, async (fd) => {
    const initial = fstatSync(fd, { bigint: true });
    const length = row.byte_length;
    if (
      initial.size !== BigInt(length) ||
      offset > length ||
      initial.nlink < 1n ||
      initial.nlink > 2n
    )
      return unavailable;
    const video = JSON.parse(row.receipt).artifact.kind === 'video';
    const uploaded = row.context_kind === 'message' && video;
    if (video && length > (uploaded ? UPLOADED_VIDEO_MAX_BYTES : VIDEO_MAX_BYTES))
      return { accepted: false as const, reason: 'size_limit' as const };
    const before = stamp(initial);
    const key = uploaded && (initial.mode & 0o222n) === 0n ? `${root}\0${row.sha256}` : null;
    const chunk = Buffer.alloc(Math.min(maxBytes, length - offset));
    const read =
      key && verifiedUploads.get(key) === before
        ? await readRange(fd, offset, chunk)
        : await verifyAndRead(fd, length, row.sha256, offset, chunk);
    if (!read || stamp(fstatSync(fd, { bigint: true })) !== before) return unavailable;
    if (key) {
      verifiedUploads.delete(key);
      verifiedUploads.set(key, before);
      if (verifiedUploads.size > MAX_VERIFIED_UPLOADS)
        verifiedUploads.delete(verifiedUploads.keys().next().value!);
    }
    return {
      accepted: true as const,
      data: chunk.toString('base64'),
      nextOffset: offset + chunk.length,
      byteLength: length,
      sha256: row.sha256,
      complete: offset + chunk.length === length,
    };
  });
  return result.accepted
    ? result.value
    : result.reason === 'safe_open_unavailable'
      ? result
      : unavailable;
}
