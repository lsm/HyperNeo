import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { uptime } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { readProcessIdentity, type ProcessIdentity } from '../lib/runtime-process-identity.ts';
import { isSqliteBusyError } from './busy-retry.ts';
import { Database } from './sqlite-compat.ts';

const BOOT_TIME_MARGIN_MS = 2_000;
const SQLITE_OWNER = 'hyperneo-sqlite-lock';

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const legacyLockBlocks = (superpipe({})('database-lock.legacy-admission') as PipelineAPI)
  .input(['raw', 'modifiedAt', 'bootedAt', 'pidAlive', 'identity'])
  .pipe(
    (
      raw: string,
      modifiedAt: number,
      bootedAt: number,
      pidAlive: boolean,
      identity: ProcessIdentity | null
    ) => {
      if (raw === '') return true;
      if (raw.split('\n')[1] === SQLITE_OWNER || !pidAlive) return false;
      if (!identity) return true;
      const startedAt = identity.seconds * 1_000 + identity.microseconds / 1_000;
      return modifiedAt >= Math.min(bootedAt, startedAt) - BOOT_TIME_MARGIN_MS;
    },
    ['raw', 'modifiedAt', 'bootedAt', 'pidAlive', 'identity'],
    'blocked'
  )
  .end('blocked') as (
  raw: string,
  modifiedAt: number,
  bootedAt: number,
  pidAlive: boolean,
  identity: ProcessIdentity | null
) => boolean;

export class DatabaseLock {
  private readonly lockPath: string;
  private readonly legacyFence: string;
  private lease: Database | null = null;
  private readonly releaseOnExit = () => this.release();

  constructor(private readonly dbPath: string) {
    this.lockPath = `${DatabaseLock.canonicalDbPath(dbPath)}.lock`;
    this.legacyFence = `${this.lockPath}.takeover`;
  }

  private static canonicalDbPath(path: string): string {
    let current = path;
    const visited = new Set<string>([current]);
    for (;;) {
      try {
        return realpathSync(current);
      } catch {}
      try {
        const target = readlinkSync(current);
        current = resolve(dirname(current), target);
        if (visited.has(current)) return current;
        visited.add(current);
      } catch {
        try {
          return join(realpathSync(dirname(current)), basename(current));
        } catch {
          return current;
        }
      }
    }
  }

  acquire(): void {
    if (this.dbPath === ':memory:' || this.lease) return;
    mkdirSync(dirname(this.lockPath), { recursive: true });

    const lease = new Database(`${this.lockPath}.sqlite`);
    try {
      lease.exec('BEGIN EXCLUSIVE');
      this.fenceLegacyStarts();
      try {
        this.removeAbandonedLegacyFile(this.lockPath);
        writeFileSync(this.lockPath, `${process.pid}\n${SQLITE_OWNER}\n`, {
          flag: 'wx',
          mode: 0o600,
        });
      } finally {
        rmdirSync(this.legacyFence);
      }
    } catch (error) {
      lease.close();
      if (isSqliteBusyError(error) || (error as NodeJS.ErrnoException).code === 'EEXIST')
        throw this.lockedError();
      throw error;
    }

    this.lease = lease;
    process.once('exit', this.releaseOnExit);
  }

  private fenceLegacyStarts(): void {
    if (lstatSync(this.legacyFence, { throwIfNoEntry: false })?.isDirectory()) return;
    this.removeAbandonedLegacyFile(this.legacyFence);
    mkdirSync(this.legacyFence, { mode: 0o700 });
  }

  private removeAbandonedLegacyFile(path: string): void {
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    try {
      const raw = readFileSync(fd, 'utf8').trim();
      const file = fstatSync(fd);
      const pid = Number.parseInt(raw, 10);
      const pidAlive = pid !== process.pid && isProcessAlive(pid);
      const bootedAt = Date.now() - uptime() * 1_000;
      const identity = pidAlive && file.mtimeMs < bootedAt ? readProcessIdentity(pid) : null;
      if (legacyLockBlocks(raw, file.mtimeMs, bootedAt, pidAlive, identity))
        throw this.lockedError(
          raw === '' ? 'A legacy lock is being created.' : `Legacy lock PID: ${pid}.`
        );
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (!current) return;
      if (current.dev !== file.dev || current.ino !== file.ino) throw this.lockedError();
      rmSync(path, { force: true });
    } finally {
      closeSync(fd);
    }
  }

  release(): void {
    const lease = this.lease;
    if (!lease) return;
    this.lease = null;
    process.removeListener('exit', this.releaseOnExit);

    try {
      rmSync(this.lockPath, { force: true });
    } finally {
      lease.close();
    }
  }

  private lockedError(detail?: string): Error {
    return new Error(
      '[Daemon] Another HyperNeo daemon is already running with this database.\n' +
        (detail ? `  ${detail}\n` : '') +
        `  Database: ${this.dbPath}\n` +
        '  Stop the existing process, or use --db-path to point to a different database.'
    );
  }
}
