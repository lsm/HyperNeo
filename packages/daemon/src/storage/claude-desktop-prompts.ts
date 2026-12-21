import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
const EVENTS =
  /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) \[info\] (?:Emitted tool permission request (?<raised>\S+) for (?<tool>.+) in session (?<session>local_\S+)$|Received permission response for (?<answered>[^\s:]+):|Permission request (?<aborted>\S+) for .* aborted$|(?<started>Starting app ))/gm;

export interface ClaudeDesktopPrompt {
  id: string;
  sessionId: string;
  tool: string;
  at: number;
}

type OpenPrompts = Map<string, ClaudeDesktopPrompt>;

function applyEvents(text: string, prompts: OpenPrompts): void {
  for (const match of text.matchAll(EVENTS)) {
    const { raised, tool, session, answered, aborted, started } = match.groups ?? {};
    if (started) prompts.clear();
    else if (raised)
      prompts.set(raised, {
        id: raised,
        sessionId: session,
        tool,
        at: new Date(`${match[1]}T${match[2]}`).getTime(),
      });
    else prompts.delete(answered ?? aborted);
  }
}

async function followLog(file: FileHandle, from: number, prompts: OpenPrompts): Promise<number> {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  let offset = from;
  for (;;) {
    const { bytesRead } = await file.read(buffer, 0, CHUNK_BYTES, offset);
    const lines = buffer.subarray(0, bytesRead).lastIndexOf(NEWLINE) + 1;
    if (!lines && bytesRead < CHUNK_BYTES) return offset;
    applyEvents(buffer.toString('utf8', 0, lines), prompts);
    offset += lines || bytesRead;
  }
}

export function createClaudeDesktopPromptReader(
  logsDir: string
): () => Promise<ClaudeDesktopPrompt[]> {
  const prompts: OpenPrompts = new Map();
  let read: { ino: number; offset: number } | undefined;

  const finishRotated = async () => {
    const file = await open(join(logsDir, 'main1.log')).catch(() => null);
    if (!file) return;
    try {
      const { ino } = await file.stat();
      await followLog(file, ino === read?.ino ? read.offset : 0, prompts);
    } finally {
      await file.close();
    }
  };

  return async () => {
    const file = await open(join(logsDir, 'main.log')).catch(() => null);
    if (!file) return [...prompts.values()];
    try {
      const { ino, size } = await file.stat();
      if (read?.ino !== ino || size < read.offset) {
        await finishRotated();
        read = { ino, offset: 0 };
      }
      read.offset = await followLog(file, read.offset, prompts);
    } finally {
      await file.close();
    }
    return [...prompts.values()];
  };
}
