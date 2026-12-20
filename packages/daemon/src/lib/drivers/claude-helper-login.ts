import { z } from 'zod';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  locateClaudeTranscript,
} from './claude-desktop-adapter.ts';
import {
  type ClaudeLogin,
  LoginSchema,
  differentLogin,
  parseJson,
  readClaudeLogin,
} from './claude-login.ts';
import { readTailLines } from './transcript-tail.ts';

const OWNER_TAIL_BYTES = 256 * 1024;
const OwnerRowSchema = z.object({ type: z.literal('session-owner') });

function lastOwnerRow(transcript: readonly string[]): unknown {
  return transcript
    .filter((line) => line.includes('"session-owner"'))
    .map(parseJson)
    .findLast((row) => OwnerRowSchema.safeParse(row).success);
}

async function readOwnerRow(path: string): Promise<unknown> {
  for (let bytes = OWNER_TAIL_BYTES; ; bytes *= 4) {
    const { lines, truncated } = await readTailLines(path, bytes);
    const row = lastOwnerRow(lines);
    if (row || !truncated) return row;
  }
}

function belongsToAnotherLogin(ownerRow: unknown, login: ClaudeLogin): boolean {
  const owner = LoginSchema.safeParse(ownerRow).data;
  return !!owner && differentLogin(owner, login);
}

export async function retireOtherLogins(
  records: readonly ClaudeDesktopRecord[],
  isHelper: (record: ClaudeDesktopRecord) => boolean,
  deps: ClaudeDesktopAdapterDeps
): Promise<ClaudeDesktopRecord[]> {
  const helpers = records.filter((record) => !record.isArchived && isHelper(record));
  const login = helpers.length ? await readClaudeLogin(deps.homeDir) : undefined;
  if (!login) return [...records];
  const retired = await Promise.all(
    helpers.map(async (record) => {
      const path = await locateClaudeTranscript(deps.projectsDir, record).catch(() => null);
      const owner = path && (await readOwnerRow(path).catch(() => null));
      return belongsToAnotherLogin(owner, login) ? record : undefined;
    })
  );
  return records.map((record) =>
    retired.includes(record) ? { ...record, isArchived: true } : record
  );
}
