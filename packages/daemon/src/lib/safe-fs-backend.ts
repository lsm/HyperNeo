import { randomUUID } from 'node:crypto';
import { close, constants, fstat, fstatSync, realpathSync, type Stats } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { promisify } from 'node:util';
import { measureLagSync } from './event-loop-activity.ts';
import { openArtifact, type ArtifactOpen } from './artifact-open.ts';

const closeDescriptor = promisify(close);
const statDescriptor = promisify(fstat);
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const AT_SYMLINK_NOFOLLOW = process.platform === 'darwin' ? 0x20 : 0x100;
const STAT_MODE_OFFSET = process.platform === 'darwin' ? 8 : process.arch === 'arm64' ? 16 : 24;
let darwinStatModeOffset: number | undefined;

interface BunFfiModule {
  toArrayBuffer: (pointer: unknown, offset: number, length: number) => ArrayBuffer;
  dlopen: (
    path: string,
    symbols: Record<
      string,
      {
        args: unknown[];
        returns: unknown;
      }
    >
  ) => {
    symbols: LibcSymbols;
  };
  FFIType: Record<string, unknown>;
}

interface LibcSymbols {
  close: (fd: number) => number;
  fchmod: (fd: number, mode: number) => number;
  fchmodat: (fd: number, path: Buffer, mode: number, flags: number) => number;
  fstatat: (fd: number, path: Buffer, stat: Buffer, flags: number) => number;
  mkdirat: (fd: number, path: Buffer, mode: number) => number;
  openat: (fd: number, path: Buffer, flags: number, mode: number) => number;
  renameat: (oldFd: number, oldPath: Buffer, newFd: number, newPath: Buffer) => number;
  unlinkat: (fd: number, path: Buffer, flags: number) => number;
  write: (fd: number, buffer: Buffer, length: number) => number | bigint;
}

interface SafeFsBackend {
  library: ReturnType<BunFfiModule['dlopen']>;
  atFdcwd: number;
  symbols: LibcSymbols;
  errno: () => number;
}

export interface SafeFsBackendModule {
  replaceFileWithinWorkspace: typeof replaceFileWithinWorkspace;
  withArtifactDescriptor: typeof withArtifactDescriptor;
  withStoredArtifactDescriptor: typeof withStoredArtifactDescriptor;
}

let backendPromise: Promise<SafeFsBackend> | undefined;

function cString(value: string): Buffer {
  return Buffer.from(`${value}\0`);
}

function throwFsError(operation: string, path: string, backend?: SafeFsBackend): never {
  const errno = backend?.errno();
  const code = Object.entries(osConstants.errno).find(([, value]) => value === errno)?.[0];
  throw Object.assign(
    new Error(
      `${code ? `${code}: ` : ''}Unable to ${operation} workspace filesystem path: ${path}`
    ),
    { code, errno }
  );
}

export function isSafeFsSupported(): boolean {
  return process.platform === 'darwin' || process.platform === 'linux';
}

function platformLibraryCandidates(): string[] {
  if (process.platform === 'darwin') return ['/usr/lib/libSystem.B.dylib'];
  if (process.platform !== 'linux') return [];
  const muslArch =
    process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch;
  return [
    'libc.so.6',
    `libc.musl-${muslArch}.so.1`,
    `/lib/libc.musl-${muslArch}.so.1`,
    `/usr/lib/libc.musl-${muslArch}.so.1`,
    `/lib/ld-musl-${muslArch}.so.1`,
  ];
}

async function loadSafeFsBackend(): Promise<SafeFsBackend> {
  const candidates = platformLibraryCandidates();
  if (candidates.length === 0) {
    throw new Error(`Safe filesystem operations are unavailable on ${process.platform}`);
  }

  try {
    const moduleName = ['bun', 'ffi'].join(':');
    const ffi = (await import(moduleName)) as unknown as BunFfiModule;
    const errnoSymbol = process.platform === 'darwin' ? '__error' : '__errno_location';
    const definitions = {
      [errnoSymbol]: { args: [], returns: ffi.FFIType.ptr },
      close: { args: [ffi.FFIType.i32], returns: ffi.FFIType.i32 },
      fchmod: { args: [ffi.FFIType.i32, ffi.FFIType.u32], returns: ffi.FFIType.i32 },
      fchmodat: {
        args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.u32, ffi.FFIType.i32],
        returns: ffi.FFIType.i32,
      },
      fstatat: {
        args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.ptr, ffi.FFIType.i32],
        returns: ffi.FFIType.i32,
      },
      mkdirat: {
        args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.u32],
        returns: ffi.FFIType.i32,
      },
      openat: {
        args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32, ffi.FFIType.u32],
        returns: ffi.FFIType.i32,
      },
      renameat: {
        args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32, ffi.FFIType.cstring],
        returns: ffi.FFIType.i32,
      },
      unlinkat: {
        args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32],
        returns: ffi.FFIType.i32,
      },
      write: {
        args: [ffi.FFIType.i32, ffi.FFIType.ptr, ffi.FFIType.u64],
        returns: ffi.FFIType.i64,
      },
    };

    for (const candidate of candidates) {
      try {
        const library = measureLagSync('safe-fs:load', () => ffi.dlopen(candidate, definitions));
        const { symbols } = library;
        return {
          library,
          atFdcwd: process.platform === 'darwin' ? -2 : -100,
          symbols,
          errno: () =>
            new DataView(
              ffi.toArrayBuffer(
                (symbols as unknown as Record<string, () => unknown>)[errnoSymbol](),
                0,
                4
              )
            ).getInt32(0, true),
        };
      } catch {}
    }
  } catch {}

  throw new Error(`Safe filesystem operations are unavailable on ${process.platform}`);
}

function getSafeFsBackend(): Promise<SafeFsBackend> {
  backendPromise ??= loadSafeFsBackend();
  return backendPromise;
}

let writerBackend: Promise<SafeFsBackend> | undefined;
function getWriterBackend() {
  writerBackend ??= loadSafeFsBackend();
  return writerBackend;
}

function validateSegments(segments: string[]): void {
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        segment.includes('\0') ||
        segment.includes('/')
    )
  ) {
    throwFsError('access', segments.join('/'));
  }
}

function openDirectory(symbols: LibcSymbols, parentFd: number, name: string, flags = 0): number {
  return symbols.openat(
    parentFd,
    cString(name),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | flags,
    0
  );
}

function closeFile(symbols: LibcSymbols, fd: number): void {
  if (fd >= 0) symbols.close(fd);
}

function openRootDirectory(
  symbols: LibcSymbols,
  atFdcwd: number,
  workspaceRoot: string,
  flags = 0,
  failed?: () => unknown
): number {
  let directoryFd = openDirectory(symbols, atFdcwd, '/', flags);
  for (const component of workspaceRoot.split('/')) {
    if (!component) continue;
    if (directoryFd < 0) return -1;
    const nextFd = openDirectory(symbols, directoryFd, component, flags);
    if (nextFd < 0) failed?.();
    closeFile(symbols, directoryFd);
    directoryFd = nextFd;
  }
  return directoryFd;
}

export function locateStatModeOffset(statBuf: Buffer, knownMode: number, fallback: number): number {
  for (let offset = 0; offset + 2 <= statBuf.length && offset < 32; offset += 2) {
    if (statBuf.readUInt16LE(offset) === knownMode) return offset;
  }
  return fallback;
}

function getDarwinStatModeOffset(symbols: LibcSymbols, directoryFd: number): number {
  if (darwinStatModeOffset !== undefined) return darwinStatModeOffset;
  const knownMode = fstatSync(directoryFd).mode & 0xffff;
  const statBuf = Buffer.alloc(256);
  symbols.fstatat(directoryFd, cString('.'), statBuf, AT_SYMLINK_NOFOLLOW);
  darwinStatModeOffset = locateStatModeOffset(statBuf, knownMode, STAT_MODE_OFFSET);
  return darwinStatModeOffset;
}

export function decodeStatMode(statBuf: Buffer, modeOffset: number, modeWidth: 2 | 4): number {
  const mode =
    modeWidth === 2 ? statBuf.readUInt16LE(modeOffset) : statBuf.readUInt32LE(modeOffset);
  return (mode & 0o170000) === 0o100000 ? mode & 0o777 : FILE_MODE;
}

function replacementMode(symbols: LibcSymbols, directoryFd: number, fileName: string): number {
  let fileFd = symbols.openat(
    directoryFd,
    cString(fileName),
    constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    0
  );
  if (fileFd < 0) {
    fileFd = symbols.openat(
      directoryFd,
      cString(fileName),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      0
    );
  }
  if (fileFd >= 0) {
    try {
      const stats = fstatSync(fileFd);
      return stats.isFile() ? stats.mode & 0o777 : FILE_MODE;
    } finally {
      closeFile(symbols, fileFd);
    }
  }

  const statBuf = Buffer.alloc(256);
  if (symbols.fstatat(directoryFd, cString(fileName), statBuf, AT_SYMLINK_NOFOLLOW) !== 0) {
    return FILE_MODE;
  }
  const modeOffset =
    process.platform === 'darwin'
      ? getDarwinStatModeOffset(symbols, directoryFd)
      : STAT_MODE_OFFSET;
  const modeWidth = process.platform === 'darwin' ? 2 : 4;
  return decodeStatMode(statBuf, modeOffset, modeWidth);
}

async function openWorkspacePath(
  workspace: string,
  segments: string[],
  createParents: boolean,
  backend?: SafeFsBackend
): Promise<{ symbols: LibcSymbols; directoryFd: number; fileName: string }> {
  validateSegments(segments);
  const { atFdcwd, symbols } = backend ?? (await getSafeFsBackend());
  let workspaceRoot = workspace;
  try {
    workspaceRoot = realpathSync(workspace);
  } catch {
    throwFsError('open', workspace);
  }
  let directoryFd = openRootDirectory(symbols, atFdcwd, workspaceRoot);
  if (directoryFd < 0) throwFsError('open', workspace, backend);

  try {
    for (const segment of segments.slice(0, -1)) {
      let nextFd = openDirectory(symbols, directoryFd, segment);
      if (nextFd < 0 && createParents) {
        const created = symbols.mkdirat(directoryFd, cString(segment), DIRECTORY_MODE) === 0;
        nextFd = openDirectory(symbols, directoryFd, segment);
        if (created && nextFd >= 0) {
          try {
            if (symbols.fchmod(nextFd, DIRECTORY_MODE) !== 0)
              throwFsError('chmod', segment, backend);
          } catch (error) {
            closeFile(symbols, nextFd);
            throw error;
          }
        } else if (created) {
          if (
            symbols.fchmodat(directoryFd, cString(segment), DIRECTORY_MODE, AT_SYMLINK_NOFOLLOW) ===
            0
          ) {
            nextFd = openDirectory(symbols, directoryFd, segment);
          }
        }
      }
      if (nextFd < 0) throwFsError('open', segment, backend);
      closeFile(symbols, directoryFd);
      directoryFd = nextFd;
    }

    const fileName = segments.at(-1);
    if (!fileName) throwFsError('access', workspace);
    return { symbols, directoryFd, fileName };
  } catch (error) {
    closeFile(symbols, directoryFd);
    throw error;
  }
}

export async function replaceFileWithinWorkspace(
  workspace: string,
  segments: string[],
  data: Uint8Array | null,
  signal?: AbortSignal
) {
  return replaceWorkspaceFile(
    workspace,
    segments,
    data === null ? null : Buffer.from(data),
    await getWriterBackend(),
    signal
  );
}

async function replaceWorkspaceFile(
  workspace: string,
  segments: string[],
  data: Buffer | null,
  backend: SafeFsBackend,
  signal?: AbortSignal
) {
  if (signal?.aborted) throw new Error('workspace filesystem write cancelled');
  const { symbols, directoryFd, fileName } = await openWorkspacePath(
    workspace,
    segments,
    data !== null,
    backend
  );
  const temporaryName = `.workspace-${randomUUID()}`;
  let temporaryExists = false;

  try {
    if (data === null) {
      if (symbols.unlinkat(directoryFd, cString(fileName), 0) !== 0)
        throwFsError('remove', fileName, backend);
      return;
    }
    const mode = replacementMode(symbols, directoryFd, fileName);
    if (signal?.aborted) throw new Error('workspace filesystem write cancelled');
    const fileFd = symbols.openat(
      directoryFd,
      cString(temporaryName),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NONBLOCK |
        constants.O_NOFOLLOW,
      FILE_MODE
    );
    if (fileFd < 0) throwFsError('open', fileName, backend);
    temporaryExists = true;

    let closed = -1;
    try {
      let offset = 0;
      while (offset < data.length) {
        if (signal?.aborted) throw new Error('workspace filesystem write cancelled');
        const written = Number(symbols.write(fileFd, data.subarray(offset), data.length - offset));
        if (written <= 0) throwFsError('write', fileName, backend);
        offset += written;
      }
      if (symbols.fchmod(fileFd, mode) !== 0) throwFsError('chmod', fileName, backend);
    } finally {
      closed = symbols.close(fileFd);
    }
    if (closed !== 0) throwFsError('write', fileName, backend);

    if (signal?.aborted) throw new Error('workspace filesystem write cancelled');
    if (
      symbols.renameat(directoryFd, cString(temporaryName), directoryFd, cString(fileName)) !== 0
    ) {
      throwFsError('replace', fileName, backend);
    }
    temporaryExists = false;
  } finally {
    if (temporaryExists) symbols.unlinkat(directoryFd, cString(temporaryName), 0);
    closeFile(symbols, directoryFd);
  }
}

export async function acquireArtifact(root: string, segments: string[]): Promise<ArtifactOpen> {
  const backend = await getSafeFsBackend().catch(() => null);
  if (!backend) return { accepted: false, reason: 'safe_open_unavailable' };
  try {
    validateSegments(segments);
    if (!root.startsWith('/') || root.includes('\0')) throw new Error('invalid_root');
    if (root !== '/') validateSegments(root.split('/').filter(Boolean));
  } catch {
    return { accepted: false, reason: 'unsafe_path' };
  }
  let errno: number | undefined;
  const failed = () => {
    errno ??= backend.errno();
    return { accepted: false as const, reason: 'unsafe_path' as const, errno };
  };
  const { symbols, atFdcwd } = backend;
  const cloexec = process.platform === 'darwin' ? 0x1000000 : 0x80000;
  let directoryFd = openRootDirectory(symbols, atFdcwd, root, cloexec, failed);
  if (directoryFd < 0) return failed();
  try {
    for (const segment of segments.slice(0, -1)) {
      const nextFd = openDirectory(symbols, directoryFd, segment, cloexec);
      if (nextFd < 0) return failed();
      closeFile(symbols, directoryFd);
      directoryFd = nextFd;
    }
    const fd = symbols.openat(
      directoryFd,
      cString(segments[segments.length - 1]),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW | cloexec,
      0
    );
    return fd < 0 ? failed() : { accepted: true, fd };
  } finally {
    closeFile(symbols, directoryFd);
  }
}

async function withRegularArtifactDescriptor<Value>(
  root: string,
  segments: string[],
  consume: (fd: number, initial: Stats) => Value | Promise<Value>,
  maxLinks: number,
  onOpenError?: (errno: number) => void
): Promise<
  | { accepted: true; value: Value }
  | { accepted: false; reason: 'safe_open_unavailable' | 'unsafe_path' }
> {
  const result = await openArtifact(root, segments);
  if (!result.accepted) {
    if (result.errno !== undefined) onOpenError?.(result.errno);
    return { accepted: false, reason: result.reason };
  }
  const fileFd = result.fd;
  try {
    const initial = await statDescriptor(fileFd);
    if (!initial.isFile() || initial.nlink < 1 || initial.nlink > maxLinks)
      return { accepted: false, reason: 'unsafe_path' };
    return { accepted: true, value: await consume(fileFd, initial) };
  } finally {
    await closeDescriptor(fileFd);
  }
}

export function withArtifactDescriptor<Value>(
  root: string,
  segments: string[],
  consume: (fd: number, initial: Stats) => Value | Promise<Value>,
  onOpenError?: (errno: number) => void
) {
  return withRegularArtifactDescriptor(root, segments, consume, 1, onOpenError);
}

export function withStoredArtifactDescriptor<Value>(
  root: string,
  sha256: string,
  consume: (fd: number, initial: Stats) => Value | Promise<Value>
) {
  return withRegularArtifactDescriptor(root, ['blobs', sha256], consume, 2);
}
