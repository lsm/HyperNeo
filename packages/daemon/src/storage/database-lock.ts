import { execFileSync } from 'node:child_process';
import {
  closeSync,
  fstatSync,
  linkSync,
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

function readProcessStartedAt(pid: number): number | null {
  if (process.platform !== 'darwin') return null;
  try {
    const started = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim();
    const time = Date.parse(`${started} UTC`);
    return Number.isFinite(time) ? time : null;
  } catch {
    return null;
  }
}

const legacyLockBlocks = (superpipe({})('database-lock.legacy-admission') as PipelineAPI)
  .input(['raw', 'modifiedAt', 'bootedAt', 'pidAlive', 'startedAt'])
  .pipe(
    (
      raw: string,
      modifiedAt: number,
      bootedAt: number,
      pidAlive: boolean,
      startedAt: number | null
    ) => {
      if (raw !== '' && (!pidAlive || raw.split('\n')[1] === SQLITE_OWNER)) return false;
      return (
        startedAt === null || modifiedAt >= Math.min(bootedAt, startedAt) - BOOT_TIME_MARGIN_MS
      );
    },
    ['raw', 'modifiedAt', 'bootedAt', 'pidAlive', 'startedAt'],
    'blocked'
  )
  .end('blocked') as (
  raw: string,
  modifiedAt: number,
  bootedAt: number,
  pidAlive: boolean,
  startedAt: number | null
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
      lease.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
      this.publishLegacyPid();
    } catch (error) {
      lease.close();
      if (isSqliteBusyError(error) || (error as NodeJS.ErrnoException).code === 'EEXIST')
        throw this.lockedError();
      throw error;
    }

    this.lease = lease;
    process.once('exit', this.releaseOnExit);
  }

  private publishLegacyPid(): void {
    if (!lstatSync(this.legacyFence, { throwIfNoEntry: false })?.isDirectory()) {
      this.removeAbandonedLegacyFile(this.legacyFence);
      mkdirSync(this.legacyFence, { mode: 0o700 });
    }
    const staged = join(this.legacyFence, 'pid');
    try {
      rmSync(staged, { force: true });
      this.removeAbandonedLegacyFile(this.lockPath);
      const marker = `${process.pid}\n${SQLITE_OWNER}\n`;
      writeFileSync(staged, marker, { flag: 'wx', mode: 0o600 });
      try {
        linkSync(staged, this.lockPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw error;
        writeFileSync(this.lockPath, marker, { flag: 'wx', mode: 0o600 });
      }
    } finally {
      try {
        rmSync(staged, { force: true });
      } finally {
        rmdirSync(this.legacyFence);
      }
    }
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
      const startedAt =
        file.mtimeMs < bootedAt && (pidAlive || raw === '')
          ? readProcessStartedAt(raw === '' ? 1 : pid)
          : null;
      if (legacyLockBlocks(raw, file.mtimeMs, bootedAt, pidAlive, startedAt)) {
        if (raw !== '') throw this.lockedError(`Legacy lock PID: ${pid}.`);
        throw new Error(
          `[Daemon] Cannot verify an empty legacy lock at ${path}.\n` +
            '  Confirm that the older daemon and any offline rebuild are stopped, ' +
            'then remove the empty lock and retry.'
        );
      }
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
