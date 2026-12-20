import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';

export const LoginSchema = z.object({
  accountUuid: z.string().min(1),
  organizationUuid: z.string().min(1),
});
const ConfigSchema = z.object({ oauthAccount: LoginSchema });
export type ClaudeLogin = z.infer<typeof LoginSchema>;

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function differentLogin(a: ClaudeLogin, b: ClaudeLogin): boolean {
  return a.accountUuid !== b.accountUuid || a.organizationUuid !== b.organizationUuid;
}

export async function readClaudeLogin(homeDir: string): Promise<ClaudeLogin | undefined> {
  const text = await readFile(join(homeDir, '.claude.json'), 'utf8').catch(() => '');
  return ConfigSchema.safeParse(parseJson(text)).data?.oauthAccount;
}

function recordLogin(sessionsDir: string, recordPath: string): ClaudeLogin | undefined {
  const [accountUuid, organizationUuid, file] = relative(sessionsDir, recordPath).split(sep);
  return file ? { accountUuid, organizationUuid } : undefined;
}

export async function recordOfAnotherLogin(
  recordPath: string,
  deps: { sessionsDir: string; homeDir: string }
): Promise<boolean> {
  const login = await readClaudeLogin(deps.homeDir);
  const owner = login && recordLogin(deps.sessionsDir, recordPath);
  return !!owner && differentLogin(owner, login);
}
