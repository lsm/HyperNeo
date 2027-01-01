import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip, gunzip } from 'node:zlib';

// oxlint-disable-next-line no-console
const logWarn = console.warn;

const gunzipAsync = promisify(gunzip);
const CLI_ARCHIVE_CHUNK_BYTES = 128 * 1024;
const TAR_BLOCK_SIZE = 512;
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const NETWORK_CURL_CODES = new Set([5, 6, 7, 18, 28, 35, 52, 55, 56]);
const DISK_CURL_CODE = 23;
const RANGE_NOT_SUPPORTED_CURL_CODE = 33;
const HTTP_ERROR_CURL_CODE = 22;
const STALL_SECONDS = 120;
const CURL_PATIENCE = [
  '--connect-timeout',
  '30',
  '--speed-limit',
  '1',
  '--speed-time',
  String(STALL_SECONDS),
];

export const PACKAGE_DOWNLOAD_WAIT_MS = 45_000;

export class PackageDownloadError extends Error {
  override name = 'PackageDownloadError';
}

type CurlFailure = { code?: number | string; stderr: string; host?: string };

type TarEntry = { path: string; mode: number; data: Buffer };

export function isMusl(): boolean {
  if (process.platform !== 'linux') return false;
  for (const libDir of ['/lib', '/lib64']) {
    try {
      const files = readdirSync(libDir);
      if (files.some((f) => f.startsWith('ld-musl'))) return true;
    } catch {}
  }
  return false;
}

function registryUrl(): string {
  return (process.env.npm_config_registry || DEFAULT_REGISTRY).replace(/\/$/, '');
}

function registryHost(): string {
  try {
    return new URL(registryUrl()).hostname;
  } catch {
    return 'unknown registry';
  }
}

export function describeCurlFailure(failure: CurlFailure, host: string): string {
  if (failure.code === 'ENOENT') return 'curl is not installed or not on PATH';
  if (failure.code === DISK_CURL_CODE) return 'Disk full or not writable.';
  if (typeof failure.code === 'number' && NETWORK_CURL_CODES.has(failure.code))
    return `Cannot reach npm registry at ${host}.`;
  const detail = typeof failure.code === 'number' ? ` (curl exit ${failure.code})` : '';
  return `npm request failed${detail}.`;
}

export function describeWriteFailure(err: unknown): string {
  const { code, message } = err as NodeJS.ErrnoException;
  return code === 'ENOSPC' ? `disk full: ${message}` : message;
}

export function mustRestartDownload(failure: CurlFailure): boolean {
  return (
    failure.code === RANGE_NOT_SUPPORTED_CURL_CODE ||
    (failure.code === HTTP_ERROR_CURL_CODE && /\b416\b/.test(failure.stderr))
  );
}

function curl(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let host: string | undefined;
    try {
      host = new URL(args[args.length - 1]).hostname;
    } catch {}
    execFile(
      'curl',
      ['-sS', ...CURL_PATIENCE, ...args],
      { encoding: 'utf-8' },
      (err, stdout, stderr) =>
        err
          ? reject({ code: (err as { code?: number | string }).code, stderr, host } as CurlFailure)
          : resolve(String(stdout))
    );
  });
}

async function sha512OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return `sha512-${hash.digest('base64')}`;
}

async function fetchNpmPackageMeta(
  packageName: string,
  version: string,
  registry: string
): Promise<{ tarballUrl: string; integrity: string }> {
  const url = `${registry.replace(/\/$/, '')}/${encodeURIComponent(packageName)}/${version}`;
  const response = (await curl(['-f', url])).trim();
  let meta: { dist?: { tarball?: string; integrity?: string } };
  try {
    meta = JSON.parse(response);
  } catch {
    throw new Error('registry returned a web page, not package metadata (blocked by the network?)');
  }
  const tarballUrl = meta?.dist?.tarball;
  const integrity = meta?.dist?.integrity;
  if (tarballUrl && integrity) return { tarballUrl, integrity };
  throw new Error(`npm metadata for ${packageName}@${version} has no tarball`);
}

async function resumeTarball(url: string, destPath: string): Promise<void> {
  const download = () => curl(['-fL', '-C', '-', '-o', destPath, url]);
  await download().catch(async (failure: CurlFailure) => {
    if (!mustRestartDownload(failure)) throw failure;
    rmSync(destPath, { force: true });
    await download();
  });
}

async function fetchVerifiedTarball(
  packageName: string,
  version: string,
  destPath: string,
  registry: string
): Promise<void> {
  const meta = await fetchNpmPackageMeta(packageName, version, registry);
  if (existsSync(destPath) && (await sha512OfFile(destPath)) === meta.integrity) return;
  await resumeTarball(meta.tarballUrl, destPath);
  const actualIntegrity = await sha512OfFile(destPath);
  if (actualIntegrity === meta.integrity) return;
  rmSync(destPath, { force: true });
  throw new Error(
    `integrity mismatch for ${packageName}@${version}: expected ${meta.integrity}, got ${actualIntegrity}`
  );
}

async function runPackageManager(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const fail = (err: { code?: number | string }) => {
      if (err.code === 'ENOENT' || command === 'pnpm') return resolve(null);
      if (command === 'npm' && process.platform === 'win32' && err.code === 'EINVAL')
        return resolve(null);
      const detail = typeof err.code === 'number' ? ` (exit ${err.code})` : '';
      if (command === 'npm') {
        if (typeof err.code === 'string') {
          const code = /^E[A-Z0-9_]{1,31}$/.test(err.code) ? ` (${err.code})` : '';
          return reject(new Error(`npm could not start${code}`));
        }
        reject(
          new Error(
            `npm could not download the package${detail}; check your npm registry and login`
          )
        );
        return;
      }
      reject(new Error(`${command} failed while preparing the package download${detail}`));
    };
    try {
      execFile(command, args, { encoding: 'utf-8' }, (err, stdout) => {
        if (err) return fail(err);
        resolve(String(stdout).trim());
      });
    } catch (error) {
      fail(error as NodeJS.ErrnoException);
    }
  });
}

async function downloadWithConfiguredManager(
  packageName: string,
  version: string,
  destPath: string
): Promise<void> {
  const directory = await mkdtemp(join(dirname(destPath), '.npm-pack-'));
  try {
    const output = await runPackageManager('npm', [
      'pack',
      `${packageName}@${version}`,
      '--pack-destination',
      directory,
    ]);
    if (output !== null) {
      const archives = readdirSync(directory).filter((name) => name.endsWith('.tgz'));
      if (archives.length !== 1) throw new Error('npm pack returned no package');
      await rename(join(directory, archives[0]), destPath);
      return;
    }
    const registry = await runPackageManager('pnpm', ['config', 'get', 'registry']);
    await fetchVerifiedTarball(packageName, version, destPath, registry || registryUrl());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function downloadVerifiedTarball(
  packageName: string,
  version: string,
  destPath: string
): Promise<void> {
  try {
    mkdirSync(dirname(destPath), { recursive: true });
    await downloadWithConfiguredManager(packageName, version, destPath);
  } catch (err) {
    const reason =
      err instanceof Error
        ? describeWriteFailure(err)
        : describeCurlFailure(err as CurlFailure, (err as CurlFailure).host ?? registryHost());
    logWarn(`[npm-package-download] ${packageName}@${version}: ${reason}`);
    throw new PackageDownloadError(reason);
  }
}

export function waitForDownload<T>(
  download: Promise<T>,
  waitMs: number,
  name: string,
  timeoutError = () => new Error(`${name} is still downloading (ETIMEDOUT ${registryHost()}:443)`)
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    download,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeoutError()), waitMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function* tarFiles(archive: Buffer): Generator<TarEntry> {
  let offset = 0;
  while (offset + TAR_BLOCK_SIZE <= archive.length) {
    const header = archive.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (header.every((b: number) => b === 0)) return;

    // oxlint-disable-next-line no-control-regex -- tar headers use NUL-padding; \x00 is intentional
    const stripNul = (s: string) => s.replace(/\x00/g, '');
    const field = (start: number, end: number) =>
      stripNul(header.subarray(start, end).toString('utf-8'));
    const name = field(0, 100);
    const prefix = field(345, 500);
    const sizeOctal = field(124, 136).trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    const typeFlag = header.subarray(156, 157).toString('utf-8');
    const dataStart = offset + TAR_BLOCK_SIZE;

    if (typeFlag === '0' || typeFlag === '\0' || typeFlag === '') {
      yield {
        path: (prefix ? `${prefix}/${name}` : name).replace(/^package\//, ''),
        mode: parseInt(field(100, 108).trim() || '644', 8) & 0o777,
        data: archive.subarray(dataStart, dataStart + size),
      };
    }
    offset = dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  }
}

export async function extractFileFromTarGz(
  tarballPath: string,
  targetFileName: string,
  destPath: string
): Promise<void> {
  const { list } = await import('tar');
  const staging = await mkdtemp(join(dirname(destPath), '.npm-extract-'));
  try {
    const output = join(staging, 'binary');
    let found = false;
    await pipeline(
      createReadStream(tarballPath),
      createGunzip({ chunkSize: CLI_ARCHIVE_CHUNK_BYTES }),
      async (source) => {
        const chunks = source[Symbol.asyncIterator]();
        const input = {
          async *[Symbol.asyncIterator]() {
            for (let chunk = await chunks.next(); !chunk.done; chunk = await chunks.next())
              yield chunk.value;
          },
        };
        await list({
          input,
          strict: true,
          async onEntry(entry) {
            if (
              found ||
              (entry.type !== 'File' && entry.type !== 'OldFile') ||
              entry.path.replace(/^package\//, '') !== targetFileName ||
              entry.size === 0
            )
              return;
            await pipeline(entry.body, createWriteStream(output));
            found = true;
          },
        });
        while (!(await chunks.next()).done) {
          // Consume the gzip footer even when the tar reader stops at the archive terminator.
        }
      }
    );
    if (!found) throw new Error(`File "${targetFileName}" not found in tarball`);
    await rename(output, destPath);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function isSafeTarPath(path: string): boolean {
  return !path.startsWith('/') && !path.split(/[\\/]/).some((part) => part === '..');
}

export async function extractPackageFromTarGz(tarballPath: string, destDir: string): Promise<void> {
  const archive = await gunzipAsync(await readFile(tarballPath));
  const entries = [...tarFiles(archive)];
  if (!entries.every((entry) => isSafeTarPath(entry.path)))
    throw new Error(`Refusing tarball with an unsafe path: ${tarballPath}`);
  for (const entry of entries) {
    const destPath = join(destDir, entry.path);
    await mkdir(dirname(destPath), { recursive: true });
    await writeFile(destPath, entry.data, { mode: entry.mode });
  }
}
