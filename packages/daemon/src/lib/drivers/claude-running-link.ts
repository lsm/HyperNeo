import { isClaudeRemoteControlUrl } from '@hyperneo/shared/types/remote-control';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { SpawnFn } from '../runtime-spawn/index.ts';
import { readRegistration } from './claude-inbox-endpoint.ts';
import { claudeSessionOwner, type ClaudeSessionIdentity } from './claude-session-owner.ts';

const LinkedRegistrationSchema = z.object({
  procStart: z.string(),
  bridgeSessionId: z.string(),
});

const startTime = (text: string) => Date.parse(`${text.trim()} UTC`);

export function claudeRunningLink(
  session: ClaudeSessionIdentity,
  registration: unknown,
  startedAt: string
): string | undefined {
  if (claudeSessionOwner(session, registration) !== 'desktop') return undefined;
  const linked = LinkedRegistrationSchema.safeParse(registration);
  if (!linked.success || startTime(linked.data.procStart) !== startTime(startedAt))
    return undefined;
  const url = `https://claude.ai/code/${linked.data.bridgeSessionId}`;
  return isClaudeRemoteControlUrl(url) ? url : undefined;
}

async function readProcessStart({ pid }: ClaudeSessionIdentity, spawn: SpawnFn): Promise<string> {
  try {
    const ps = spawn(['/bin/ps', '-o', 'lstart=', '-p', String(pid)], {
      env: { LC_ALL: 'C', TZ: 'UTC' },
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const [output] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
    return output;
  } catch {
    return '';
  }
}

export const readClaudeRunningLink = (superpipe({})('read-claude-running-link') as PipelineAPI)
  .input(['session', 'registrationsDir', 'spawn'])
  .pipe(readRegistration, ['session', 'registrationsDir'], 'registration')
  .pipe(readProcessStart, ['session', 'spawn'], 'startedAt')
  .pipe(claudeRunningLink, ['session', 'registration', 'startedAt'], 'link')
  .endAsync('link') as (
  session: ClaudeSessionIdentity,
  registrationsDir: string,
  spawn: SpawnFn
) => Promise<string | undefined>;
