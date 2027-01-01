import { type FileHandle, open, stat } from 'node:fs/promises';
import { workEntryTime } from './work-messages.ts';

const SCAN_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

function scanHumanInput<Entry extends { timestamp?: unknown }>(
  lines: readonly string[],
  since: number,
  parse: (line: string) => Entry | null,
  human: (entry: Entry) => boolean
) {
  let firstAt: number | undefined;
  let malformed = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = parse(line);
    if (!entry) {
      malformed = true;
      continue;
    }
    const at = workEntryTime(entry.timestamp);
    firstAt ??= at;
    if (human(entry)) {
      if (at === undefined) malformed = true;
      else if (at >= since) return { found: true, firstAt, malformed };
    }
  }
  return { found: false, firstAt, malformed };
}

export function transcriptHumanInputSince<Entry extends { timestamp?: unknown }>(
  lines: readonly string[],
  truncated: boolean,
  since: number,
  parse: (line: string) => Entry | null,
  human: (entry: Entry) => boolean
): boolean | undefined {
  const { found, firstAt, malformed } = scanHumanInput(lines, since, parse, human);
  if (found) return true;
  return firstAt !== undefined && !malformed && (!truncated || firstAt < since) ? false : undefined;
}

export async function readOlderTranscriptInput<Entry extends { timestamp?: unknown }>(
  path: string,
  since: number,
  parse: (line: string) => Entry | null,
  human: (entry: Entry) => boolean
): Promise<boolean | undefined> {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return undefined;
  try {
    const initial = await handle.stat();
    let prefix = Buffer.alloc(0);
    let dated = false;
    for (let end = initial.size; end > 0; ) {
      const start = Math.max(0, end - SCAN_CHUNK_BYTES);
      const bytes = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
      if (bytesRead !== bytes.length) return undefined;
      end = start;
      const split = start === 0 ? 0 : bytes.indexOf(10) + 1;
      const joined = Buffer.concat([bytes.subarray(split), prefix]);
      if (joined.length > MAX_LINE_BYTES) return undefined;
      if (start > 0 && split === 0) {
        prefix = joined;
        continue;
      }
      prefix = bytes.subarray(0, split);
      const { found, firstAt, malformed } = scanHumanInput(
        joined.toString('utf8').split('\n'),
        since,
        parse,
        human
      );
      if (found) return true;
      if (malformed) return undefined;
      dated ||= firstAt !== undefined;
      if (start === 0 || (firstAt !== undefined && firstAt < since)) {
        const current = await stat(path);
        return dated &&
          current.dev === initial.dev &&
          current.ino === initial.ino &&
          current.size === initial.size &&
          current.mtimeMs === initial.mtimeMs &&
          current.ctimeMs === initial.ctimeMs
          ? false
          : undefined;
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

export async function readTailLines(
  path: string,
  bytes: number,
  since = 0,
  project?: (line: Buffer) => string
): Promise<{ lines: string[]; truncated: boolean }> {
  const handle = await open(path, 'r');
  try {
    return await readOpenTailLines(handle, bytes, since, project);
  } finally {
    await handle.close();
  }
}

export async function readOpenTailLines(
  handle: FileHandle,
  bytes: number,
  since = 0,
  project?: (line: Buffer) => string
): Promise<{ lines: string[]; truncated: boolean }> {
  const { size } = await handle.stat();
  const start = Math.min(size, Math.max(since, size - bytes));
  const buffer = Buffer.alloc(size - start);
  await handle.read(buffer, 0, buffer.length, start);
  if (project) {
    const lines: string[] = [];
    let from = 0;
    if (start > since) {
      from = buffer.indexOf(10) + 1;
      if (!from) return { lines, truncated: true };
    }
    for (
      let newline = buffer.indexOf(10, from);
      newline !== -1;
      newline = buffer.indexOf(10, from)
    ) {
      lines.push(project(buffer.subarray(from, newline)));
      from = newline + 1;
    }
    lines.push(project(buffer.subarray(from)));
    return { lines, truncated: start > since };
  }
  const lines = buffer.toString('utf8').split('\n');
  return { lines: start > since ? lines.slice(1) : lines, truncated: start > since };
}
