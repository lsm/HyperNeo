import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { codexUsageWindows } from '../providers/anthropic-to-codex-bridge-provider.ts';
import { type PlanUsage, PLAN_USAGE_CACHE_MS, unknownUsage } from './claude-login-usage.ts';
import { connectCodexAppServer, connectRecoveredCodexAppServer } from './codex-app-server.ts';
import { codexAppServerSocketPath } from './worker-directories.ts';

const CONNECT_MS = 10_000;

const WindowSchema = z
  .object({
    usedPercent: z.number(),
    windowDurationMins: z.number().nullish(),
    resetsAt: z.number().nullish(),
  })
  .nullish();
const RateLimitsSchema = z.object({
  rateLimits: z.object({ primary: WindowSchema, secondary: WindowSchema }),
});
type Reading = { response: unknown; checkedAt: number };

export interface CodexLoginUsageDeps {
  rateLimits(): Promise<unknown>;
  now(): number;
}

function describeUsage({ response, checkedAt }: Reading, now: number): PlanUsage {
  if (!response)
    return unknownUsage(
      'Codex did not answer. Check that the Codex app is open and signed in.',
      checkedAt
    );
  const windows = codexUsageWindows(RateLimitsSchema.safeParse(response).data?.rateLimits);
  if (!windows.length) return unknownUsage('Codex returned no plan usage.', checkedAt);
  const read = (label: string, name: string) => {
    const window = windows.find((entry) => entry.label === label);
    if (!window)
      return {
        figure: 'unknown' as const,
        reason: `Codex reports no ${name} window for this plan.`,
      };
    if (window.resetAt && Date.parse(window.resetAt) <= now)
      return {
        figure: 'unknown' as const,
        reason: `The ${name} window has reset since Codex reported it.`,
      };
    return { figure: { usedPercent: window.used, resetAt: window.resetAt } };
  };
  const fiveHour = read('5 hours', '5-hour');
  const weekly = read('7 days', '7-day');
  const reason = [fiveHour.reason, weekly.reason].filter(Boolean).join(' ');
  return {
    fiveHour: fiveHour.figure,
    weekly: weekly.figure,
    ...(reason ? { reason } : {}),
    checkedAt,
  };
}

const readCodexLogin = (superpipe({})('codex-login-usage') as PipelineAPI)
  .input(['latest', 'deps'])
  .pipe((latest: () => Promise<Reading>) => latest(), 'latest', 'reading')
  .pipe((deps: CodexLoginUsageDeps) => deps.now(), 'deps', 'now')
  .pipe(describeUsage, ['reading', 'now'], 'usage')
  .endAsync('usage') as (
  latest: () => Promise<Reading>,
  deps: CodexLoginUsageDeps
) => Promise<PlanUsage>;

export function createCodexLoginUsage(
  deps: CodexLoginUsageDeps
): () => Promise<Record<string, PlanUsage>> {
  let cached: { at: number; response: Promise<unknown> } | undefined;
  const latest = async (): Promise<Reading> => {
    if (!cached || deps.now() - cached.at >= PLAN_USAGE_CACHE_MS)
      cached = { at: deps.now(), response: deps.rateLimits().catch(() => null) };
    const { at, response } = cached;
    return { response: await response, checkedAt: at };
  };
  return async () => ({ 'codex-desktop': await readCodexLogin(latest, deps) });
}

export const codexLoginUsageSource: CodexLoginUsageDeps = {
  rateLimits: async () => {
    const server = await connectRecoveredCodexAppServer(
      (signal) => connectCodexAppServer(codexAppServerSocketPath(), undefined, { signal }),
      async () => false,
      undefined,
      CONNECT_MS
    );
    try {
      return await server.call('account/rateLimits/read', {});
    } finally {
      await server.close();
    }
  },
  now: Date.now,
};
