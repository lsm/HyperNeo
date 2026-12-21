import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { writeAtomic } from './claude-native-writes.ts';
import type { Rejected } from './types.ts';
import { reject } from './work-operations.ts';

export const DESKTOP_SESSION_SERVER = 'ccd_session_mgmt';
const SERVER = `mcp__${DESKTOP_SESSION_SERVER}`;
export const HELPER_TOOLS = [
  'archive_session',
  'get_session',
  'send_message',
  'set_remote_control',
  'unarchive_session',
].map((name) => `${SERVER}__${name}`);

const Rules = z.array(z.string()).optional();
const Settings = z
  .object({ permissions: z.object({ allow: Rules, ask: Rules, deny: Rules }).loose().optional() })
  .loose();
type Settings = z.infer<typeof Settings>;
type HelperSettings = { helper: Settings; user: Settings | null };

function covers(rule: string, tool: string): boolean {
  if (rule === SERVER) return true;
  const pattern = rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${pattern}$`).test(tool);
}

function planHelperRules(
  { helper, user }: HelperSettings,
  archiveOnly: boolean
): {
  settings: Settings | null;
  problem?: string;
} {
  const tools = archiveOnly ? [`${SERVER}__archive_session`] : HELPER_TOOLS;
  const held = tools.flatMap((tool) => {
    const kind = (['deny', 'ask'] as const).find((key) =>
      [helper, user].some((settings) =>
        settings?.permissions?.[key]?.some((rule) => covers(rule, tool))
      )
    );
    return kind ? [{ tool, kind }] : [];
  });
  const allow = helper.permissions?.allow ?? [];
  const missing = tools.filter(
    (tool) => !allow.includes(tool) && !held.some((rule) => rule.tool === tool)
  );
  const problems = [
    ...(held.length
      ? [
          `Your Claude settings have ${held.map(({ kind, tool }) => `${kind === 'ask' ? 'an ask' : 'a deny'} rule for ${tool}`).join(', ')}. The Claude Desktop helper needs these tools, and HyperNeo does not override the rules.`,
        ]
      : []),
    ...(user
      ? []
      : [
          `HyperNeo could not read ~/.claude/settings.json, so it cannot tell whether a deny or ask rule there stops the Claude Desktop helper from using ${tools.join(', ')}.`,
        ]),
  ];
  return {
    settings: missing.length
      ? { ...helper, permissions: { ...helper.permissions, allow: [...allow, ...missing] } }
      : null,
    problem: problems.join(' ') || undefined,
  };
}

async function readSettings(path: string): Promise<Settings> {
  const text = await readFile(path, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  return Settings.parse(JSON.parse(text));
}

export async function requireDesktopSendAllowed(
  homeDir: string
): Promise<{ value: true } | { reason: Rejected }> {
  const user = await readSettings(join(homeDir, '.claude', 'settings.json')).catch(() => null);
  const tool = `${SERVER}__send_message`;
  const held = (['deny', 'ask'] as const).find((key) =>
    user?.permissions?.[key]?.some((rule) => covers(rule, tool))
  );
  return user && !held
    ? { value: true }
    : {
        reason: reject(
          'not_delivered',
          user
            ? `Your Claude settings have a ${held} rule for ${tool}, and HyperNeo does not override it.`
            : `HyperNeo could not read ~/.claude/settings.json to check for a rule on ${tool}.`
        ),
      };
}

const helperSettingsPath = (folder: string) => join(folder, '.claude', 'settings.local.json');

const runHelperRules = (superpipe({})('claude-desktop-helper-rules') as PipelineAPI)
  .input(['folder', 'homeDir', 'archiveOnly'])
  .pipe(
    async (folder: string, homeDir: string): Promise<HelperSettings> => ({
      helper: await readSettings(helperSettingsPath(folder)),
      user: await readSettings(join(homeDir, '.claude', 'settings.json')).catch(() => null),
    }),
    ['folder', 'homeDir'],
    'current'
  )
  .pipe(planHelperRules, ['current', 'archiveOnly'], 'plan')
  .pipe(
    async (folder: string, plan: ReturnType<typeof planHelperRules>) => {
      const path = helperSettingsPath(folder);
      await mkdir(dirname(path), { recursive: true });
      if (plan.settings) await writeAtomic(path, plan.settings);
      return plan.problem;
    },
    ['folder', 'plan'],
    'problem'
  )
  .endAsync('problem') as typeof ensureClaudeHelperRules;

export function ensureClaudeHelperRules(
  folder: string,
  homeDir: string,
  archiveOnly = false
): Promise<string | undefined> {
  return runHelperRules(folder, homeDir, archiveOnly).catch(
    (error: unknown) =>
      `HyperNeo could not check the allow rules for ${HELPER_TOOLS.join(', ')} in the Claude Desktop helper folder: ${error instanceof Error ? error.message : String(error)}`
  );
}

const ToolBlock = z.union([
  z.object({
    type: z.literal('tool_use'),
    id: z.string(),
    name: z.string(),
    input: z.unknown().optional(),
  }),
  z.object({ type: z.literal('tool_result'), tool_use_id: z.string() }),
]);
const ToolRow = z.object({ message: z.object({ content: z.array(z.unknown()) }) });

export type ClaudePendingTools = Map<string, { name: string; input?: unknown }>;

export function trackClaudeTools(open: ClaudePendingTools, row: unknown): void {
  for (const part of ToolRow.safeParse(row).data?.message.content ?? []) {
    const block = ToolBlock.safeParse(part).data;
    if (block?.type === 'tool_use') open.set(block.id, { name: block.name, input: block.input });
    else if (block) open.delete(block.tool_use_id);
  }
}

export function claudePendingTool(lines: readonly string[]): string | undefined {
  const open: ClaudePendingTools = new Map();
  for (const line of lines) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    trackClaudeTools(open, row);
  }
  return [...open.values()].at(-1)?.name;
}
