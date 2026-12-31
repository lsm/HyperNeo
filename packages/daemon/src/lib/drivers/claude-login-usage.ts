import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { SDKControlGetUsageResponse } from '@hyperneo/shared/sdk';
import { withoutCopiedClaudeToken } from '../copied-claude-token.ts';
import { usageWindowsFromControl, WINDOW_LABELS } from '../providers/anthropic-usage-source.ts';
import { runClaudeControlQuery } from '../providers/claude-control-query.ts';
import { findExecutable } from './find-executable.ts';

export const PLAN_USAGE_CACHE_MS = 5 * 60_000;
const UNKNOWN = 'unknown' as const;

const PlanWindowSchema = z.union([
  z.object({ usedPercent: z.number(), resetAt: z.string().nullable() }),
  z.literal(UNKNOWN),
]);
export const PlanUsageSchema = z.object({
  fiveHour: PlanWindowSchema,
  weekly: PlanWindowSchema,
  reason: z.string().optional(),
  checkedAt: z.number(),
});
export type PlanUsage = z.infer<typeof PlanUsageSchema>;

const LoginSchema = z.object({
  loggedIn: z.literal(true),
  authMethod: z.literal('claude.ai'),
  orgId: z.string().min(1).optional(),
});
type Login = z.infer<typeof LoginSchema>;
type Reading = { login: Login | null; usage: PlanUsage };

export interface ClaudeLoginUsageDeps {
  login(env: NodeJS.ProcessEnv): Promise<unknown>;
  usage(env: NodeJS.ProcessEnv): Promise<SDKControlGetUsageResponse>;
  desktopOrganization(): Promise<string | null>;
  now(): number;
}

export const unknownUsage = (reason: string, checkedAt: number): PlanUsage => ({
  fiveHour: UNKNOWN,
  weekly: UNKNOWN,
  reason,
  checkedAt,
});

function describeUsage(
  login: Login | null,
  response: SDKControlGetUsageResponse | null,
  checkedAt: number
): Reading {
  if (!login)
    return {
      login,
      usage: unknownUsage('The claude CLI on this machine has no Claude login to read.', checkedAt),
    };
  const windows = usageWindowsFromControl(response);
  if (!windows) return { login, usage: unknownUsage('Claude returned no plan usage.', checkedAt) };
  const named = (label: string) => {
    const window = windows.find((entry) => entry.label === label);
    return window ? { usedPercent: window.used, resetAt: window.resetAt } : UNKNOWN;
  };
  const fiveHour = named(WINDOW_LABELS.five_hour);
  return {
    login,
    usage: {
      fiveHour,
      weekly: named(WINDOW_LABELS.seven_day),
      ...(fiveHour === UNKNOWN
        ? { reason: 'Claude returned no 5-hour window for this login.' }
        : {}),
      checkedAt,
    },
  };
}

function usageByDriver(
  { login, usage }: Reading,
  desktopOrganization: string | null
): Record<string, PlanUsage> {
  return {
    'claude-code': usage,
    'claude-desktop':
      login?.orgId && login.orgId === desktopOrganization
        ? usage
        : unknownUsage(
            "Claude Desktop's account could not be matched to the claude CLI login.",
            usage.checkedAt
          ),
  };
}

const readClaudeLogin = (superpipe({})('claude-login-usage') as PipelineAPI)
  .input(['env', 'deps'])
  .pipe(
    async (env: NodeJS.ProcessEnv, deps: ClaudeLoginUsageDeps) =>
      LoginSchema.safeParse(await deps.login(env).catch(() => null)).data ?? null,
    ['env', 'deps'],
    'login'
  )
  .pipe(
    async (login: Login | null, env: NodeJS.ProcessEnv, deps: ClaudeLoginUsageDeps) =>
      login ? deps.usage(env).catch(() => null) : null,
    ['login', 'env', 'deps'],
    'response'
  )
  .pipe((deps: ClaudeLoginUsageDeps) => deps.now(), 'deps', 'checkedAt')
  .pipe(describeUsage, ['login', 'response', 'checkedAt'], 'reading')
  .endAsync('reading') as (env: NodeJS.ProcessEnv, deps: ClaudeLoginUsageDeps) => Promise<Reading>;

export function createClaudeLoginUsage(
  deps: ClaudeLoginUsageDeps
): () => Promise<Record<string, PlanUsage>> {
  let cached: { at: number; reading: Promise<Reading> } | undefined;
  return async () => {
    if (!cached || deps.now() - cached.at >= PLAN_USAGE_CACHE_MS)
      cached = {
        at: deps.now(),
        reading: readClaudeLogin(withoutCopiedClaudeToken(process.env), deps),
      };
    const [reading, organization] = await Promise.all([
      cached.reading,
      deps.desktopOrganization().catch(() => null),
    ]);
    return usageByDriver(reading, organization);
  };
}

export async function readDesktopOrganization(sessionsDir: string): Promise<string | null> {
  const entries = await readdir(sessionsDir, { recursive: true }).catch(() => []);
  const sessions = await Promise.all(
    entries
      .filter((path) => /^[^/]+\/[^/]+\/local_[^/]+\.json$/.test(path))
      .map(async (path) => ({
        organization: basename(dirname(path)),
        at: await stat(join(sessionsDir, path)).then(
          (file) => file.mtimeMs,
          () => 0
        ),
      }))
  );
  return sessions.sort((a, b) => b.at - a.at)[0]?.organization ?? null;
}

async function claudeCli(): Promise<string> {
  const command = await findExecutable('claude');
  if (!command) throw new Error('claude is not installed on PATH.');
  return command;
}

export function claudeLoginUsageSource(desktopSessionsDir: string): ClaudeLoginUsageDeps {
  return {
    login: async (env) => {
      const { stdout } = await promisify(execFile)(
        await claudeCli(),
        ['auth', 'status', '--json'],
        {
          env,
          timeout: 10_000,
        }
      );
      return JSON.parse(stdout);
    },
    usage: async (env) =>
      runClaudeControlQuery(
        {
          env,
          cwd: homedir(),
          pathToClaudeCodeExecutable: await claudeCli(),
          persistSession: false,
        },
        (query) =>
          query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
            skipBehaviors: true,
          }) as Promise<SDKControlGetUsageResponse>
      ),
    desktopOrganization: () => readDesktopOrganization(desktopSessionsDir),
    now: Date.now,
  };
}
