import { open } from 'node:fs/promises';
import { workEntryTime } from './work-messages.ts';

export function transcriptHumanInputSince<Entry extends { timestamp?: unknown }>(
  lines: readonly string[],
  truncated: boolean,
  since: number,
  parse: (line: string) => Entry | null,
  human: (entry: Entry) => boolean
): boolean | undefined {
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
      else if (at >= since) return true;
    }
  }
  return firstAt !== undefined && !malformed && (!truncated || firstAt <= since)
    ? false
    : undefined;
}

export async function readTailLines(
  path: string,
  bytes: number,
  since = 0
): Promise<{ lines: string[]; truncated: boolean }> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.min(size, Math.max(since, size - bytes));
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    return { lines: start > since ? lines.slice(1) : lines, truncated: start > since };
  } finally {
    await handle.close();
  }
}
