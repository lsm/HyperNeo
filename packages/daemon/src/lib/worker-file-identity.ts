import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const limits = { timeout: 5_000, maxBuffer: 1024 * 1024 };

async function readPlist<T>(command: string, args: string[]): Promise<T> {
  const { stdout } = await exec(command, args, limits);
  const json = exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], limits);
  json.child.stdin?.on('error', () => {});
  json.child.stdin?.end(stdout);
  return JSON.parse((await json).stdout) as T;
}

type Disk = {
  VolumeUUID?: string;
  FilesystemType?: string;
  BusProtocol?: string;
  APFSPhysicalStores?: { APFSPhysicalStore?: string }[];
};

type DiskImages = {
  images?: { 'image-path'?: string; 'system-entities'?: { 'dev-entry'?: string }[] }[];
};

type NVMe = {
  SPNVMeDataType?: { _items?: { bsd_name?: string; device_serial?: string }[] }[];
};

const sameEntry = (first: BigIntStats, second: BigIntStats) =>
  first.dev === second.dev && first.ino === second.ino && first.birthtimeNs === second.birthtimeNs;

async function apfsBinding(
  path: string,
  entry: BigIntStats,
  allowImage: boolean
): Promise<string | undefined> {
  const { stdout } = await exec('/bin/df', ['-P', path], limits);
  const device = stdout.split('\n')[1]?.match(/^\/dev\/disk\d+(?:s\d+)+(?=\s)/)?.[0];
  if (!device || (await stat(device, { bigint: true })).rdev !== entry.dev) return;
  const disk = await readPlist<Disk>('/usr/sbin/diskutil', ['info', '-plist', device]);
  if (disk.FilesystemType !== 'apfs' || !disk.VolumeUUID) return;
  let backing: string | undefined;
  if (disk.BusProtocol === 'Disk Image') {
    if (!allowImage) return;
    const { images } = await readPlist<DiskImages>('/usr/bin/hdiutil', ['info', '-plist']);
    const matches = images?.filter((image) =>
      image['system-entities']?.some((entity) => entity['dev-entry'] === device)
    );
    const file = matches?.length === 1 ? matches[0]?.['image-path'] : undefined;
    if (!file || !isAbsolute(file)) return;
    const image = await lstat(file, { bigint: true });
    if (!image.isFile()) return;
    const volume = await apfsBinding(file, image, false);
    if (volume) backing = JSON.stringify([volume, String(image.ino), String(image.birthtimeNs)]);
  } else {
    const stores = disk.APFSPhysicalStores;
    const media =
      stores?.length === 1 && stores[0]?.APFSPhysicalStore?.match(/^(disk\d+)s\d+$/)?.[1];
    if (!media) return;
    const { SPNVMeDataType } = JSON.parse(
      (await exec('/usr/sbin/system_profiler', ['SPNVMeDataType', '-json'], limits)).stdout
    ) as NVMe;
    const devices = SPNVMeDataType?.flatMap((group) => group._items ?? []);
    const matches = devices?.filter((drive) => drive.bsd_name === media);
    backing = matches?.length === 1 ? matches[0]?.device_serial?.trim() : undefined;
  }
  if (backing && sameEntry(entry, await lstat(path, { bigint: true })))
    return createHash('sha256')
      .update(JSON.stringify([disk.VolumeUUID, backing]))
      .digest('hex');
}

export async function workerFileIdentity(path: string, entry: BigIntStats): Promise<string> {
  const stamp = `${entry.ino}:${entry.birthtimeNs}`;
  if (process.platform !== 'darwin') return `${entry.dev}:${stamp}`;
  const volume =
    entry.birthtimeNs > 0n
      ? await apfsBinding(path, entry, true).catch(() => undefined)
      : undefined;
  return volume ? `apfs:${volume}:${stamp}` : `unverified:${randomUUID()}`;
}
