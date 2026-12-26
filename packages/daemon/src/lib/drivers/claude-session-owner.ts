import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ClaudeDesktopPrompt } from '../../storage/claude-desktop-prompts.ts';
import type { SpawnFn } from '../runtime-spawn/index.ts';
import type { Rejected } from './types.ts';
import { reject } from './work-operations.ts';

export type ClaudeSessionOwner = 'desktop' | 'cli' | 'unknown';

export interface ClaudeSessionIdentity {
  sessionId: string;
  pid?: number;
}

export interface ClaudeRegisteredPrompt {
  id?: string;
  since?: number;
  tool?: string;
}

const RegistrationSchema = z.object({
  pid: z.number().int().positive(),
  sessionId: z.string().min(1),
  hostSessionId: z.string().optional().catch(undefined),
  procStart: z.union([z.number().positive(), z.string().min(1)]),
  entrypoint: z.string(),
  version: z.string(),
  spare: z.boolean().optional(),
  status: z.string().optional().catch(undefined),
  waitingFor: z
    .string()
    .transform((text) => text.slice(0, 200) || undefined)
    .optional()
    .catch(undefined),
  statusUpdatedAt: z.number().positive().optional().catch(undefined),
  startedAt: z.number().positive().optional().catch(undefined),
  kind: z.string().optional().catch(undefined),
  jobId: z
    .string()
    .regex(/^[\w-]+$/)
    .optional()
    .catch(undefined),
});

function matchedRegistration(live: ClaudeSessionIdentity, registration: unknown) {
  const { data } = RegistrationSchema.safeParse(registration);
  return data && live.pid === data.pid && live.sessionId === data.sessionId ? data : null;
}

export function claudeSessionOwner(
  live: ClaudeSessionIdentity,
  registration: unknown
): ClaudeSessionOwner {
  const record = matchedRegistration(live, registration);
  if (!record) return 'unknown';
  if (record.entrypoint === 'claude-desktop') return 'desktop';
  return ['cli', 'sdk-cli', 'sdk-ts'].includes(record.entrypoint) ? 'cli' : 'unknown';
}

export async function readClaudeSessionOwner(
  live: ClaudeSessionIdentity,
  sessionsDir: string
): Promise<{
  owner: ClaudeSessionOwner;
  hostSessionId?: string;
  spare?: true;
  prompt?: ClaudeRegisteredPrompt;
  waitingFor?: string;
  startedAt?: number;
  jobId?: string;
}> {
  if (!live.pid || !Number.isSafeInteger(live.pid) || live.pid <= 0) return { owner: 'unknown' };
  try {
    const registration: unknown = JSON.parse(
      await readFile(join(sessionsDir, `${live.pid}.json`), 'utf8')
    );
    const owner = claudeSessionOwner(live, registration);
    const record = matchedRegistration(live, registration);
    const spare = owner === 'desktop' && record?.spare === true;
    return {
      owner,
      ...(spare ? { spare } : {}),
      ...(record?.startedAt ? { startedAt: record.startedAt } : {}),
      ...(record?.kind === 'bg' && record.jobId ? { jobId: record.jobId } : {}),
      ...(owner === 'desktop' && record?.hostSessionId
        ? { hostSessionId: record.hostSessionId }
        : {}),
      ...(record?.status === 'waiting'
        ? {
            prompt: { since: record.statusUpdatedAt },
            ...(record.waitingFor ? { waitingFor: record.waitingFor } : {}),
          }
        : {}),
    };
  } catch {
    return { owner: 'unknown' };
  }
}

const LOG_TIME_STEP_MS = 1_000;

export function raiseClaudeAppPrompts<
  T extends {
    hostSessionId?: string;
    status: string;
    startedAt?: number;
    prompt?: ClaudeRegisteredPrompt;
    waitingFor?: string;
  },
>(sessions: readonly T[], prompts: readonly ClaudeDesktopPrompt[]): T[] {
  return sessions.map((session) => {
    const asked = prompts.find(
      (prompt) =>
        prompt.sessionId === session.hostSessionId &&
        prompt.at + LOG_TIME_STEP_MS > (session.startedAt ?? 0)
    );
    if (!asked) return session;
    if (session.prompt) return { ...session, prompt: { ...session.prompt, tool: asked.tool } };
    if (session.status !== 'busy') return session;
    return {
      ...session,
      status: 'waiting',
      prompt: { id: asked.id, since: asked.at, tool: asked.tool },
      waitingFor: `permission to use ${asked.tool}`.slice(0, 200),
    };
  });
}

const oneSpaced = (text: string) => text.trim().replace(/\s+/g, ' ');

export async function readDesktopSpares(spawn: SpawnFn, sessionsDir: string): Promise<unknown[]> {
  const files = (await readdir(sessionsDir).catch(() => [])).filter((name) =>
    /^\d+\.json$/.test(name)
  );
  const registrations = await Promise.all(
    files.map(async (name): Promise<unknown> => {
      try {
        return JSON.parse(await readFile(join(sessionsDir, name), 'utf8'));
      } catch {
        return null;
      }
    })
  );
  const spares = registrations.flatMap((registration) => {
    const { data } = RegistrationSchema.safeParse(registration);
    return data?.spare && data.entrypoint === 'claude-desktop'
      ? [{ registration, pid: data.pid, process: oneSpaced(`${data.pid} ${data.procStart}`) }]
      : [];
  });
  if (!spares.length) return [];
  try {
    const pids = spares.map(({ pid }) => pid).join(',');
    const ps = spawn(['/bin/ps', '-o', 'pid=,lstart=', '-p', pids], {
      stdout: 'pipe',
      stderr: 'ignore',
      env: { TZ: 'UTC', LC_ALL: 'C' },
    });
    const running = (await new Response(ps.stdout).text()).split('\n').map(oneSpaced);
    return spares
      .filter(({ process }) => running.includes(process))
      .map(({ registration }) => registration);
  } catch {
    return [];
  }
}

type ClaudePeer = ClaudeSessionIdentity & {
  owner?: ClaudeSessionOwner;
  spare?: true;
  status?: string;
  prompt?: ClaudeRegisteredPrompt;
  waitingFor?: string;
};

export function idleDesktopSpare(session: ClaudePeer) {
  return (
    !!session.pid &&
    session.owner === 'desktop' &&
    session.spare === true &&
    session.status === 'idle' &&
    !session.prompt &&
    !session.waitingFor
  );
}

export function claudeDeliverySessions<T extends ClaudePeer>(
  sessionId: string,
  live: readonly T[]
) {
  if (
    !live.some(
      (session) => session.sessionId === sessionId && session.owner === 'cli' && session.pid
    )
  )
    return live;
  return live.filter((session) => session.sessionId !== sessionId || !idleDesktopSpare(session));
}

export function requireClaudePeerOwner(
  sessionId: string,
  live: readonly ClaudePeer[]
): { value: ClaudeSessionIdentity & { owner: 'cli' | 'desktop' } } | { reason: Rejected } {
  const candidates = claudeDeliverySessions(sessionId, live).filter(
    (session) => session.sessionId === sessionId
  );
  const session = candidates[0];
  return candidates.length === 1 &&
    (session.owner === 'cli' || session.owner === 'desktop') &&
    typeof session.pid === 'number' &&
    Number.isSafeInteger(session.pid) &&
    session.pid > 0
    ? { value: { sessionId, pid: session.pid, owner: session.owner } }
    : {
        reason: reject(
          'unreachable',
          'Claude session ownership is unknown or ambiguous. The daemon will not resume it or choose a fallback channel.'
        ),
      };
}

export function requireClaudeCliOwner(
  sessionId: string,
  live: readonly (ClaudeSessionIdentity & { owner?: ClaudeSessionOwner })[]
): { value: ClaudeSessionIdentity & { owner: 'cli' } } | { reason: Rejected } {
  const candidates = live.filter((session) => session.sessionId === sessionId);
  if (candidates.some((session) => session.owner === 'desktop')) {
    return {
      reason: reject(
        'unsupported',
        'Claude Desktop owns this session. Its management channel is unavailable to the daemon; open the session in Claude Desktop.'
      ),
    };
  }
  const session = candidates[0];
  return candidates.length === 1 && session.owner === 'cli' && session.pid
    ? { value: { sessionId: session.sessionId, pid: session.pid, owner: 'cli' } }
    : {
        reason: reject(
          'unreachable',
          'Claude session ownership is unknown. The daemon will not resume it or choose a fallback channel.'
        ),
      };
}
