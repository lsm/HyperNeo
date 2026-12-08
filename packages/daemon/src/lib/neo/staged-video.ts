import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArtifactRef } from '@hyperneo/shared/types/artifact-file';
import {
  UPLOADED_VIDEO_MAX_BYTES,
  VIDEO_HEADER_BYTES,
  videoContainerType,
} from '@hyperneo/shared/types/video-container';
import type { Database } from '../../storage/sqlite-compat.ts';
import { ArtifactFileReadRepository } from '../../storage/repositories/artifact-file-read-repository.ts';
import { artifactCaptureOwner } from '../artifacts/capture-owner.ts';
import { resolveStorageAdmission } from '../artifacts/resolve-operation.ts';
import { getDataDir } from '../data-dir.ts';
import type { UploadVideo } from '../rpc-handlers/attachment-upload-route.ts';

export type PreparedVideo = {
  artifact: Omit<ArtifactRef, 'daemonId'>;
  sha256: string;
  path: string;
};

export async function prepareStagedVideo(
  db: Database,
  staging: string,
  requestId: string,
  workspace: string,
  index: number,
  { source }: UploadVideo
) {
  const { sha256, media_type, name } = source;
  const artifactId = createHash('sha256')
    .update(JSON.stringify([requestId, index, source]))
    .digest('hex');
  const repo = new ArtifactFileReadRepository(db);
  const previous = repo.get(artifactId);
  if (previous)
    return {
      artifact: JSON.parse(previous.receipt).artifact as ArtifactRef,
      sha256,
      path: previous.source_path,
    };

  const data = getDataDir();
  const file = await open(
    join(staging, sha256),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error;
    return null;
  });
  if (!file) return null;
  let size: number;
  try {
    const info = await file.stat();
    if (!info.isFile()) return null;
    size = info.size;
    const head = Buffer.alloc(VIDEO_HEADER_BYTES);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    if (videoContainerType(head.subarray(0, bytesRead)) !== media_type) return null;
    const store = await artifactCaptureOwner(db, data);
    const captured = await store.capture(
      {
        size,
        async write(snapshot) {
          const digest = createHash('sha256');
          let written = 0;
          for await (const chunk of file.createReadStream({ autoClose: false, end: size - 1 })) {
            digest.update(chunk);
            written += chunk.length;
            await snapshot.writeFile(chunk);
          }
          return written === size && digest.digest('hex') === sha256 ? sha256 : null;
        },
      },
      resolveStorageAdmission,
      UPLOADED_VIDEO_MAX_BYTES
    );
    if (!captured.accepted) return null;
  } finally {
    await file.close();
  }

  const path = `attachment-${artifactId}.${media_type === 'video/mp4' ? 'mp4' : 'mov'}`;
  const temporary = join(workspace, `.${randomUUID()}.part`);
  try {
    await copyFile(join(data, 'artifacts', 'blobs', sha256), temporary, constants.COPYFILE_EXCL);
    await rename(temporary, join(workspace, path));
  } finally {
    await rm(temporary, { force: true });
  }
  return {
    artifact: { artifactId, title: name, kind: 'video' as const, byteLength: size },
    sha256,
    path,
  } satisfies PreparedVideo;
}
