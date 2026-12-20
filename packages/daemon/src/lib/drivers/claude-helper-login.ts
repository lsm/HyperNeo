import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  locateClaudeTranscript,
} from './claude-desktop-adapter.ts';
import { readTailLines } from './transcript-tail.ts';

const OWNER_TAIL_BYTES = 256 * 1024;
const LoginSchema = z.object({
  accountUuid: z.string().min(1),
  organizationUuid: z.string().min(1),
});
const OwnerRowSchema = LoginSchema.extend({ type: z.literal('session-owner') });
const ConfigSchema = z.object({ oauthAccount: LoginSchema });
type ClaudeLogin = z.infer<typeof LoginSchema>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function belongsToAnotherLogin(
  transcript: readonly string[],
  login: ClaudeLogin | undefined
): boolean {
  const owner = transcript
    .flatMap((line) => OwnerRowSchema.safeParse(parseJson(line)).data ?? [])
    .at(-1);
  return (
    !!owner &&
    !!login &&
    (owner.accountUuid !== login.accountUuid || owner.organizationUuid !== login.organizationUuid)
  );
}

async function readClaudeLogin(homeDir: string): Promise<ClaudeLogin | undefined> {
  const text = await readFile(join(homeDir, '.claude.json'), 'utf8').catch(() => '');
  return ConfigSchema.safeParse(parseJson(text)).data?.oauthAccount;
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
      const tail = path && (await readTailLines(path, OWNER_TAIL_BYTES).catch(() => null));
      return tail && belongsToAnotherLogin(tail.lines, login) ? record : undefined;
    })
  );
  return records.map((record) =>
    retired.includes(record) ? { ...record, isArchived: true } : record
  );
}
