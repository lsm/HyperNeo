import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { WorkTurnPage } from '../../storage/work-turn-page.ts';
import { replayWindow } from './antigravity-history.ts';

const unavailable: WorkTurnPage = { turns: [], availability: 'reply_unavailable' };
const Row = z.object({
  role: z.enum(['user', 'assistant']),
  message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }),
});
const Text = z.object({ type: z.literal('text'), text: z.string() });

async function transcriptIn(root: string, project: string, id: string) {
  const folder = join(root, project, 'agent-transcripts');
  for (const file of [join(folder, id, `${id}.jsonl`), join(folder, `${id}.jsonl`)]) {
    if (!(await lstat(file).catch(() => null))?.isFile()) continue;
    const resolved = await realpath(file).catch(() => null);
    if (!resolved) continue;
    const path = relative(root, resolved);
    if (path && !path.startsWith(`..${sep}`) && !isAbsolute(path)) return resolved;
  }
}

async function locateTranscript(home: string, folder: string, id: string) {
  const root = await realpath(join(home, '.cursor', 'projects')).catch(() => null);
  if (!root) return;
  const workspace = folder.replace(/^[/\\]+/, '').replace(/[^a-zA-Z0-9_-]/g, '-');
  const preferred = await transcriptIn(root, workspace, id);
  if (preferred) return preferred;
  const projects = await readdir(root, { withFileTypes: true }).catch(() => []);
  let match: string | undefined;
  for (const entry of projects) {
    if (!entry.isDirectory() || entry.name === workspace) continue;
    const file = await transcriptIn(root, entry.name, id);
    if (!file) continue;
    if (match && match !== file) return;
    match = file;
  }
  return match;
}

function parseLine(line: string) {
  try {
    return Row.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

export async function readCursorDesktopHistory(
  home: string,
  folder: string,
  id: string,
  around: string | undefined,
  before: number,
  after: number,
  cursor: WorkTurnPage['nextCursor']
): Promise<WorkTurnPage> {
  if (!/^[\w-]{1,128}$/.test(id)) return unavailable;
  const window = replayWindow('cursor-desktop', id, around, before, after, cursor);
  if (!window) return unavailable;
  const path = await locateTranscript(home, folder, id);
  if (!path) return unavailable;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!file) return unavailable;
  const input = file.createReadStream({ encoding: 'utf8' });
  let lineNumber = 0;
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      lineNumber++;
      const row = parseLine(line);
      if (!row) continue;
      const { content } = row.message;
      const text =
        typeof content === 'string'
          ? content
          : content.flatMap((part) => Text.safeParse(part).data?.text ?? []).join('\n\n');
      window.append(row.role, text, String(lineNumber));
    }
    return window.page();
  } catch {
    return unavailable;
  } finally {
    input.destroy();
    await file.close();
  }
}
