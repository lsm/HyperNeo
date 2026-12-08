import type { ArtifactLimits, ArtifactRefusal } from '@hyperneo/shared/types/artifact-file';
import { createHash, randomUUID } from 'node:crypto';
import { constants, fstatSync, read, type Stats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { withStoredArtifactDescriptor } from '../runtime-artifact-open.ts';
import { ArtifactLimitsSchema } from './file-contracts.ts';
import type { StorageAdmission } from './capture-admission.ts';

type CaptureSource =
  | Uint8Array
  | { size: number; write: (file: FileHandle) => Promise<string | null> };
export type ArtifactCapture = (
  source: CaptureSource,
  admit: StorageAdmission,
  limit?: number
) => Promise<
  | ArtifactRefusal
  | {
      accepted: true;
      sha256: string;
      byteLength: number;
    }
>;

const readDescriptor = promisify(read);
function byteWriter(source: Uint8Array) {
  const bytes = Buffer.from(source);
  return async (file: FileHandle) => {
    await file.writeFile(bytes);
    return createHash('sha256').update(bytes).digest('hex');
  };
}
async function syncDirectory(path: string) {
  const handle = await fs.open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function inventory(root: string) {
  const entries: { area: string; name: string; byteLength: number }[] = [];
  const inodes = new Set<string>();
  let retainedBytes = 0;
  for (const area of ['blobs', 'staging']) {
    for (const name of await fs.readdir(join(root, area))) {
      const stat = await fs.lstat(join(root, area, name));
      if (!stat.isFile()) throw new Error('artifact_store_not_regular');
      entries.push({ area, name, byteLength: stat.size });
      const key = `${stat.dev}:${stat.ino}`;
      if (!inodes.has(key)) {
        retainedBytes += stat.size;
        inodes.add(key);
      }
    }
  }
  return { entries, retainedBytes };
}

async function copyDescriptor(fd: number, initial: Stats) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(256 * 1024);
  let position = 0;
  while (position < initial.size) {
    const { bytesRead } = await readDescriptor(
      fd,
      buffer,
      0,
      Math.min(buffer.length, initial.size - position),
      position
    );
    if (!bytesRead) return null;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  const after = fstatSync(fd);
  return after.dev === initial.dev &&
    after.ino === initial.ino &&
    after.size === initial.size &&
    after.mtimeMs === initial.mtimeMs &&
    after.ctimeMs === initial.ctimeMs &&
    after.nlink === initial.nlink
    ? hash.digest('hex')
    : null;
}

export async function createArtifactCaptureStore(
  root: string,
  overrides: Partial<ArtifactLimits> = {}
) {
  const limits = ArtifactLimitsSchema.parse(overrides);
  for (const area of ['blobs', 'staging'])
    await fs.mkdir(join(root, area), { recursive: true, mode: 0o700 });
  let used = (await inventory(root)).retainedBytes;
  let reserved = 0;
  let commit = Promise.resolve();
  async function lockPublication<T>(operation: () => Promise<T>): Promise<T> {
    const previous = commit;
    let release = () => {};
    commit = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async function captureSnapshot(
    source: CaptureSource,
    admitArtifactStorage: StorageAdmission,
    artifactBytes = limits.artifactBytes,
    batch?: Map<string, number>
  ) {
    const policy = { ...limits, artifactBytes };
    const size = source instanceof Uint8Array ? source.byteLength : source.size;
    const admission = admitArtifactStorage(size, policy, used, reserved);
    if (typeof admission !== 'number') return admission;
    const write = source instanceof Uint8Array ? byteWriter(source) : source.write;
    const consume = async (initial: { size: number }) => {
      const admission = admitArtifactStorage(initial.size, policy, used, reserved);
      if (typeof admission !== 'number') return admission;
      reserved += admission;
      const staged = join(root, 'staging', randomUUID());
      let added = 0;
      try {
        await syncDirectory(root);
        await syncDirectory(dirname(root));
        const snapshot = await fs.open(staged, 'wx', 0o600);
        let sha256: string | null;
        try {
          await syncDirectory(join(root, 'staging'));
          sha256 = await write(snapshot);
          if (sha256) {
            await snapshot.chmod(0o444);
            await snapshot.sync();
          }
        } finally {
          await snapshot.close();
        }
        if (!sha256) {
          await fs.unlink(staged);
          return { accepted: false as const, reason: 'unavailable' as const };
        }
        const digest = sha256;
        async function publish() {
          const blob = join(root, 'blobs', digest);
          try {
            await fs.link(staged, blob);
            added = initial.size;
            batch?.set(blob, added);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            const existing = await withStoredArtifactDescriptor(root, digest, (fd, stat) =>
              stat.size === initial.size ? copyDescriptor(fd, stat) : null
            );
            if (!existing.accepted || existing.value !== digest)
              throw new Error('artifact_blob_conflict');
          }
          await syncDirectory(join(root, 'blobs'));
          await fs.unlink(staged);
          await syncDirectory(join(root, 'staging'));
          return { accepted: true as const, sha256: digest, byteLength: initial.size };
        }
        return batch ? await publish() : await lockPublication(publish);
      } finally {
        try {
          if (batch) await fs.rm(staged, { force: true });
        } finally {
          const leftover = await fs.lstat(staged).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          used += Math.max(added, leftover?.size ?? 0);
          reserved -= admission;
        }
      }
    };
    return consume({ size });
  }
  return {
    async inspect() {
      return {
        retainedBytes: used,
        reservedBytes: reserved,
        limitBytes: limits.retainedBytes,
        warning: used + reserved >= limits.retainedBytes * limits.warningRatio,
        entries: (await inventory(root)).entries,
      };
    },
    capture(source: CaptureSource, admit: StorageAdmission, limit?: number) {
      return captureSnapshot(source, admit, limit);
    },
    captureBatch<T>(
      operation: (capture: ArtifactCapture, retain: () => void) => Promise<T>
    ): Promise<T> {
      return lockPublication(async () => {
        const created = new Map<string, number>();
        let retained = false;
        try {
          return await operation(
            (source, admit, limit) => captureSnapshot(source, admit, limit, created),
            () => {
              retained = true;
            }
          );
        } finally {
          if (!retained) {
            for (const [path, size] of created) {
              await fs.unlink(path);
              used -= size;
            }
            if (created.size) await syncDirectory(join(root, 'blobs'));
          }
        }
      });
    },
  };
}
