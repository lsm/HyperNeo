import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, open, rm, type FileHandle } from 'node:fs/promises';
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
import type { ArtifactCapture } from '../artifacts/capture-store.ts';
import { resolveStorageAdmission } from '../artifacts/resolve-operation.ts';
import { getDataDir } from '../data-dir.ts';
import type { UploadVideo } from '../rpc-handlers/attachment-upload-route.ts';

export type PreparedVideo = {
  artifact: Omit<ArtifactRef, 'daemonId'>;
  sha256: string;
  path: string;
};

const STAGED_VIDEO_PREFIX = 'Attached video: ';
export const hasStagedVideoPrefix = (text: string) => text.startsWith(STAGED_VIDEO_PREFIX);
export const stagedVideoText = (path: string, artifactId?: string) =>
  `${STAGED_VIDEO_PREFIX}${path}${artifactId ? `\nAttachment ID: ${artifactId}` : ''}`;

const missingVideo = { reason: 'An attached video is missing or invalid. Upload it again.' };

export function planStagedVideo(requestId: string, index: number, { source }: UploadVideo) {
  const artifactId = createHash('sha256')
    .update(JSON.stringify([requestId, index, source]))
    .digest('hex');
  const path = `attachment-${source.sha256}.${source.media_type === 'video/mp4' ? 'mp4' : 'mov'}`;
  return { source, artifactId, path };
}

export type StagedVideo = ReturnType<typeof planStagedVideo>;

function openVideo(path: string) {
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error;
      return null;
    }
  );
}

async function matchesVideo(file: FileHandle, size: number, sha256: string, snapshot?: FileHandle) {
  const digest = createHash('sha256');
  let written = 0;
  for await (const chunk of file.createReadStream({ autoClose: false, end: size - 1 })) {
    digest.update(chunk);
    written += chunk.length;
    if (snapshot) await snapshot.writeFile(chunk);
  }
  return written === size && digest.digest('hex') === sha256;
}

async function matchesWorkspaceCopy(path: string, size: number, sha256: string) {
  const file = await openVideo(path);
  if (!file) return false;
  try {
    const stat = await file.stat();
    return stat.isFile() && stat.size === size && (await matchesVideo(file, size, sha256));
  } finally {
    await file.close();
  }
}

async function prepareStagedVideo(
  db: Database,
  data: string,
  staging: string,
  workspace: string,
  { source, artifactId, path }: StagedVideo,
  capture: ArtifactCapture,
  copies: string[]
): Promise<{ value: PreparedVideo } | { reason: string }> {
  const { sha256, media_type, name } = source;
  const repo = new ArtifactFileReadRepository(db);
  const previous = repo.get(artifactId);
  if (previous)
    return {
      value: {
        artifact: JSON.parse(previous.receipt).artifact as ArtifactRef,
        sha256,
        path: previous.source_path,
      },
    };

  const file = await openVideo(join(staging, sha256));
  if (!file) return missingVideo;
  let size: number;
  try {
    const info = await file.stat();
    if (!info.isFile()) return missingVideo;
    size = info.size;
    const head = Buffer.alloc(VIDEO_HEADER_BYTES);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    if (videoContainerType(head.subarray(0, bytesRead)) !== media_type) return missingVideo;
    const captured = await capture(
      {
        size,
        write: async (snapshot) =>
          (await matchesVideo(file, size, sha256, snapshot)) ? sha256 : null,
      },
      resolveStorageAdmission,
      UPLOADED_VIDEO_MAX_BYTES
    );
    if (!captured.accepted) {
      if (captured.reason === 'size_limit')
        return {
          reason: `An attached video exceeds the ${UPLOADED_VIDEO_MAX_BYTES / (1024 * 1024)} MiB limit.`,
        };
      if (captured.reason === 'quota_full')
        return { reason: 'Artifact storage is full. Free space before sending the video.' };
      return missingVideo;
    }
  } finally {
    await file.close();
  }

  const destination = join(workspace, path);
  try {
    await copyFile(join(data, 'artifacts', 'blobs', sha256), destination, constants.COPYFILE_EXCL);
    copies.push(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await matchesWorkspaceCopy(destination, size, sha256)))
      return { reason: 'The existing video workspace copy is invalid.' };
  }
  return {
    value: {
      artifact: { artifactId, title: name, kind: 'video', byteLength: size },
      sha256,
      path,
    },
  };
}

export async function acceptStagedVideos<T extends { ok: boolean }>(
  db: Database,
  staging: string,
  workspace: string,
  plans: readonly StagedVideo[],
  accept: (videos: PreparedVideo[]) => Promise<T>
): Promise<T | { ok: false; reason: string }> {
  const data = getDataDir();
  const store = await artifactCaptureOwner(db, data);
  return store.captureBatch(async (capture, retain) => {
    const copies: string[] = [];
    let accepted = false;
    try {
      const videos: PreparedVideo[] = [];
      for (const plan of plans) {
        const video = await prepareStagedVideo(db, data, staging, workspace, plan, capture, copies);
        if ('reason' in video) return { ok: false, reason: video.reason };
        videos.push(video.value);
      }
      const receipt = await accept(videos);
      if (receipt.ok) {
        accepted = true;
        retain();
      }
      return receipt;
    } finally {
      if (!accepted) {
        for (const path of copies) await rm(path, { force: true });
      }
    }
  });
}
