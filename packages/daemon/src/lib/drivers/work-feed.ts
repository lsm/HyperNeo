import { closeSync, openSync, readSync } from 'node:fs';
import { access, open, readdir, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { Database as BunDatabase } from '../../storage/sqlite-compat.ts';
import { measureLagSync, runLagPhase } from '../event-loop-activity.ts';
import {
  dropWorkFeedPaths,
  readWorkFeedOffsets,
  saveWorkFeedChunk,
  type WorkFeedKind,
  type WorkFeedOffset,
  type WorkFeedTurn,
} from '../../storage/work-feed.ts';

const FEED_DEPTH = 4;
const HEAD_BYTES = 256 * 1024;
const CHUNK_BYTES = 8 * 1024 * 1024;
const FEED_BUDGET_MS = 10_000;

export interface FeedFileMeta {
  sessionId: string;
  title: string;
}

export interface FeedSource<Meta extends FeedFileMeta> {
  kind: WorkFeedKind;
  sessionOf(path: string): string;
  sharesTurnsWithSiblings?: boolean;
  meta(path: string, head: string): Meta | null;
  turns(lines: readonly string[], meta: Meta): WorkFeedTurn[];
}

export interface FeedFile {
  path: string;
  size: number;
  mtime: number;
}

export async function listFeedFilesAsync(
  root: string,
  since: number,
  depth = FEED_DEPTH
): Promise<FeedFile[]> {
  const walk = async (dir: string, level: number): Promise<FeedFile[]> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const pending = measureLagSync('feed:list:entries', () =>
      entries.map(async (entry): Promise<FeedFile[]> => {
        const path = join(dir, entry.name);
        if (entry.isFile() && !entry.name.endsWith('.jsonl')) return [];
        const info = await stat(path).catch(() => null);
        if (info?.isDirectory()) return level < depth ? walk(path, level + 1) : [];
        return info?.isFile() && entry.name.endsWith('.jsonl') && info.mtimeMs >= since
          ? [{ path, size: info.size, mtime: Math.floor(info.mtimeMs) }]
          : [];
      })
    );
    const found = await Promise.all(pending);
    return measureLagSync('feed:list:flatten', () => found.flat());
  };
  const files = await walk(root, 1);
  return measureLagSync('feed:list:sort', () => files.sort((a, b) => b.mtime - a.mtime));
}

export async function readFeedPrefix(path: string, bytes = HEAD_BYTES): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(bytes), 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

export function changedFeedFiles(
  files: readonly FeedFile[],
  offsets: ReadonlyMap<string, WorkFeedOffset>
): FeedFile[] {
  return files.filter((file) => {
    const known = offsets.get(file.path);
    return !known || known.size !== file.size || known.offset > file.size;
  });
}

function readBytes(path: string, offset: number, length: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, offset);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function readFeedLines(
  path: string,
  offset: number,
  size: number,
  maxBytes: number
): { lines: string[]; next: number } {
  const chunk = readBytes(path, offset, Math.min(maxBytes, Math.max(0, size - offset)));
  const end = chunk.lastIndexOf(0x0a);
  if (end < 0)
    return { lines: [], next: chunk.length >= maxBytes ? offset + chunk.length : offset };
  return {
    lines: chunk.subarray(0, end).toString('utf8').split('\n'),
    next: offset + end + 1,
  };
}

export function readFeedHead(path: string): string {
  return readBytes(path, 0, HEAD_BYTES).toString('utf8');
}

export async function vanishedFeedPaths(
  root: string,
  offsets: ReadonlyMap<string, WorkFeedOffset>,
  exists: (path: string) => Promise<boolean> = (path) =>
    access(path).then(
      () => true,
      () => false
    )
): Promise<string[]> {
  const paths = [...offsets.keys()].filter((path) => path.startsWith(`${root}${sep}`));
  const present = await Promise.all(paths.map(exists));
  return measureLagSync('feed:prune:missing', () =>
    paths.filter((_path, index) => !present[index])
  );
}

function planFeedPrune<Meta extends FeedFileMeta>(
  root: string,
  source: FeedSource<Meta>,
  offsets: ReadonlyMap<string, WorkFeedOffset>,
  gone: readonly string[],
  own: ReadonlySet<string> | null | undefined
) {
  const paths = new Set(gone);
  const current = [...offsets.keys()].filter((path) => path.startsWith(`${root}${sep}`));
  if (own) {
    for (const path of current) {
      if (!own.has(source.sessionOf(path))) paths.add(path);
    }
  }
  return {
    paths: [...paths],
    sessions: [...paths].map(source.sessionOf),
    reread: source.sharesTurnsWithSiblings ? current.filter((path) => !paths.has(path)) : [],
  };
}

export async function pruneWorkFeed<Meta extends FeedFileMeta>(
  db: BunDatabase,
  root: string,
  source: FeedSource<Meta>,
  offsets: Map<string, WorkFeedOffset>,
  own?: ReadonlySet<string> | null
): Promise<string[]> {
  const gone = await vanishedFeedPaths(root, offsets);
  const { paths, sessions, reread } = measureLagSync(`feed:${source.kind}:prune:plan`, () =>
    planFeedPrune(root, source, offsets, gone, own)
  );
  if (paths.length === 0) return [];
  const dropped = await dropWorkFeedPaths(db, source.kind, paths, sessions, reread);
  return measureLagSync(`feed:${source.kind}:prune:offsets`, () => {
    for (const path of paths) offsets.delete(path);
    if (dropped === 0) return [];
    for (const path of reread) offsets.set(path, { ...offsets.get(path)!, offset: 0, size: -1 });
    return reread;
  });
}

export function pendingFeedPaths(
  root: string,
  offsets: ReadonlyMap<string, WorkFeedOffset>
): string[] {
  return [...offsets].flatMap(([path, offset]) =>
    offset.size === -1 && path.startsWith(`${root}${sep}`) ? [path] : []
  );
}

export async function withKnownFeedFiles(
  listed: readonly FeedFile[],
  known: readonly string[]
): Promise<FeedFile[]> {
  const pending = measureLagSync('feed:list:known', () => {
    const seen = new Set(listed.map((file) => file.path));
    return known
      .filter((path) => !seen.has(path))
      .map(async (path) => {
        const info = await stat(path).catch(() => null);
        return info?.isFile() ? [{ path, size: info.size, mtime: Math.floor(info.mtimeMs) }] : [];
      });
  });
  const extra = await Promise.all(pending);
  return measureLagSync('feed:list:merge', () =>
    [...listed, ...extra.flat()].sort((a, b) => b.mtime - a.mtime)
  );
}

export function ownFeedFiles<Meta extends FeedFileMeta>(
  files: readonly FeedFile[],
  source: FeedSource<Meta>,
  own: ReadonlySet<string> | null | undefined
): FeedFile[] {
  return own ? files.filter((file) => own.has(source.sessionOf(file.path))) : [...files];
}

const yieldToLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

export async function feedWorkFiles<Meta extends FeedFileMeta>(
  db: BunDatabase,
  files: readonly FeedFile[],
  source: FeedSource<Meta>,
  budgetMs = FEED_BUDGET_MS,
  snapshot?: ReadonlyMap<string, WorkFeedOffset>
): Promise<{ files: number; turns: number }> {
  const started = Date.now();
  const offsets = snapshot ?? (await readWorkFeedOffsets(db));
  let done = 0;
  let turns = 0;
  for (const file of files) {
    if (Date.now() - started >= budgetMs) break;
    const known = offsets.get(file.path);
    const meta = runLagPhase(`feed:${source.kind}:head`, () =>
      source.meta(file.path, readFeedHead(file.path))
    );
    let from = known && known.offset <= file.size ? known.offset : 0;
    for (;;) {
      const { lines, next } = meta
        ? runLagPhase(`feed:${source.kind}:read`, () =>
            readFeedLines(file.path, from, file.size, CHUNK_BYTES)
          )
        : { lines: [], next: file.size };
      const found = meta
        ? runLagPhase(`feed:${source.kind}:parse`, () => source.turns(lines, meta))
        : [];
      await runLagPhase(`feed:${source.kind}:save`, () =>
        saveWorkFeedChunk(db, source.kind, meta?.title ?? '', found, file.path, {
          offset: next,
          size: next >= file.size ? file.size : -1,
          mtime: file.mtime,
        })
      );
      turns += found.length;
      await yieldToLoop();
      if (next >= file.size || next === from || Date.now() - started >= budgetMs) break;
      from = next;
    }
    done += 1;
  }
  return { files: done, turns };
}
