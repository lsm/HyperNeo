import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CLAUDE_DESKTOP_START_SESSION } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeLiveSession,
  importClaudeDesktopSession,
  loadClaudeDesktopRecords,
  waitUntilLive,
} from './claude-desktop-adapter.ts';
import { DESKTOP_SESSION_SERVER, requireDesktopSendAllowed } from './claude-helper-permissions.ts';
import { writeAtomic } from './claude-native-writes.ts';
import { createHelper } from './claude-remote-control.ts';
import type { Rejected } from './types.ts';
import { reject } from './work-operations.ts';

type Gate<Value> = { value: Value } | { reason: Rejected };
type Live = readonly ClaudeLiveSession[];
const TRIGGER = 'start-request';
const HOOK_RELOAD_MS = 6_000;
const START_POLL_MS = 2_000;
const START_POLLS = 15;

async function writeStartHook(folder: string, cliSessionId?: string) {
  const path = join(folder, '.claude', 'settings.local.json');
  await mkdir(dirname(path), { recursive: true });
  const hook = cliSessionId
    ? {
        type: 'mcp_tool',
        server: DESKTOP_SESSION_SERVER,
        tool: 'send_message',
        input: { session_id: `local_${cliSessionId}`, message: CLAUDE_DESKTOP_START_SESSION },
        timeout: 60,
      }
    : { type: 'command', command: 'true' };
  await writeAtomic(path, { hooks: { FileChanged: [{ matcher: TRIGGER, hooks: [hook] }] } });
}

const starterTitle = (cliSessionId: string) => `desktop-starter-${cliSessionId}`;
const createdStarters = new WeakMap<ClaudeDesktopAdapterDeps, string>();

async function openStarter(deps: ClaudeDesktopAdapterDeps): Promise<Gate<string>> {
  const folder = join(dirname(deps.helperDir), 'claude-desktop-starter');
  const live = new Set((await deps.liveSessions()).map((session) => session.sessionId));
  const known = (await loadClaudeDesktopRecords(deps, new Map())).flatMap((record) =>
    record.cliSessionId &&
    !record.isArchived &&
    record.cwd === folder &&
    record.title === starterTitle(record.cliSessionId)
      ? [record.cliSessionId]
      : []
  );
  if (known.some((id) => live.has(id))) return { value: folder };
  await writeStartHook(folder);
  let id = known[0] ?? createdStarters.get(deps);
  if (!id) {
    const made = await createHelper(deps, starterTitle, folder, CLAUDE_DESKTOP_START_SESSION);
    if ('reason' in made) return made;
    id = made.value.cliSessionId;
    createdStarters.set(deps, id);
  }
  const imported = await importClaudeDesktopSession(id, folder, deps);
  if (!imported.ok) return { reason: imported };
  return (await waitUntilLive(id, deps))
    ? { value: folder }
    : { reason: reject('not_delivered', 'Claude Desktop did not open the HyperNeo starter.') };
}

const startedSession = (live: Live, cliSessionId: string) =>
  live.some(
    (session) => session.sessionId === cliSessionId && session.owner === 'desktop' && !session.spare
  );

async function triggerStart(
  cliSessionId: string,
  folder: string,
  deps: ClaudeDesktopAdapterDeps
): Promise<Gate<Live>> {
  await writeStartHook(folder, cliSessionId);
  try {
    await deps.sleep(HOOK_RELOAD_MS);
    await writeFile(join(folder, TRIGGER), deps.newId());
    for (let poll = 0; poll < START_POLLS; poll++) {
      await deps.sleep(START_POLL_MS);
      const live = await deps.liveSessions();
      if (startedSession(live, cliSessionId)) return { value: live };
    }
  } finally {
    await writeStartHook(folder);
  }
  return {
    reason: reject('not_delivered', 'Claude Desktop was asked to start it and did not in time.'),
  };
}

const runStart = (superpipe({})('claude-desktop-start-session') as PipelineAPI)
  .input(['cliSessionId', 'deps'])
  .pipe((deps: ClaudeDesktopAdapterDeps) => deps.homeDir, 'deps', 'homeDir')
  .pipe(requireDesktopSendAllowed, 'homeDir', 'result:outcome')
  .pipe(openStarter, 'deps', 'result:outcome')
  .pipe(triggerStart, ['cliSessionId', 'outcome', 'deps'], 'result:outcome')
  .pipe((value: Live) => ({ value }), 'outcome', 'outcome')
  .endAsync('outcome') as (
  cliSessionId: string,
  deps: ClaudeDesktopAdapterDeps
) => Promise<Gate<Live> | Rejected>;

export function createClaudeSessionStarter(
  deps: ClaudeDesktopAdapterDeps
): NonNullable<ClaudeDesktopAdapterDeps['startSession']> {
  let last: Promise<unknown> = Promise.resolve();
  return (cliSessionId) => {
    const run = last.then(async (): Promise<Gate<Live>> => {
      const live = await deps.liveSessions();
      if (startedSession(live, cliSessionId)) return { value: live };
      const outcome = await runStart(cliSessionId, deps);
      return 'ok' in outcome ? { reason: outcome } : outcome;
    });
    last = run.catch(() => {});
    return run.catch((error: unknown) => ({
      reason: reject('not_delivered', error instanceof Error ? error.message : String(error)),
    }));
  };
}
