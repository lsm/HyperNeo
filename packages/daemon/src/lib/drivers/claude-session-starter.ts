import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CLAUDE_DESKTOP_START_SESSION } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  type ClaudeLiveSession,
  importClaudeDesktopSession,
  loadClaudeDesktopRecords,
  waitUntilLive,
} from './claude-desktop-adapter.ts';
import { DESKTOP_SESSION_SERVER, requireDesktopSendAllowed } from './claude-helper-permissions.ts';
import { writeAtomic } from './claude-native-writes.ts';
import { createHelper, starterNotRunning } from './claude-remote-control.ts';
import { DESKTOP_STARTER_NOT_RUNNING, type Rejected } from './types.ts';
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
export const starterFolder = (deps: ClaudeDesktopAdapterDeps) =>
  join(dirname(deps.helperDir), 'claude-desktop-starter');
export function isStarterRecord(
  record: ClaudeDesktopRecord,
  folder: string
): record is ClaudeDesktopRecord & { cliSessionId: string } {
  return (
    !!record.cliSessionId &&
    !record.isArchived &&
    record.cwd === folder &&
    record.title === starterTitle(record.cliSessionId)
  );
}
const unopenedStarters = new WeakMap<ClaudeDesktopAdapterDeps, string>();
const knownStarters = (records: readonly ClaudeDesktopRecord[], folder: string) =>
  [...records]
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .flatMap((record) => (isStarterRecord(record, folder) ? [record.cliSessionId] : []));

const starterStopped = (cause?: string): Rejected & { [starterNotRunning]?: true } => ({
  ...reject(
    'not_delivered',
    cause ? `${DESKTOP_STARTER_NOT_RUNNING} ${cause}` : DESKTOP_STARTER_NOT_RUNNING
  ),
  [starterNotRunning]: true,
});

type StarterPolicy = 'running-starter-only' | undefined;

async function openStarter(
  deps: ClaudeDesktopAdapterDeps,
  policy: StarterPolicy
): Promise<Gate<string>> {
  const folder = starterFolder(deps);
  const running = await deps.liveSessions();
  const live = new Set(
    running.filter((session) => session.owner === 'desktop').map((session) => session.sessionId)
  );
  const records = await loadClaudeDesktopRecords(deps, new Map());
  const known = knownStarters(records, folder);
  const unopened = unopenedStarters.get(deps);
  if (records.some((record) => record.cliSessionId === unopened)) unopenedStarters.delete(deps);
  if (known.some((id) => live.has(id))) return { value: folder };
  if (known.some((id) => running.some((session) => session.sessionId === id)))
    return { reason: starterStopped() };
  let id = known[0] ?? unopenedStarters.get(deps);
  const fresh = !id;
  await writeStartHook(folder);
  if (!id) {
    const made = await createHelper(deps, starterTitle, folder, CLAUDE_DESKTOP_START_SESSION);
    if ('reason' in made) return made;
    id = made.value.cliSessionId;
    unopenedStarters.set(deps, id);
  }
  const imported = await importClaudeDesktopSession(id, folder, deps);
  if (!imported.ok)
    return {
      reason: imported.reason === 'not_delivered' ? starterStopped(imported.detail) : imported,
    };
  if (!(fresh && policy) && (await waitUntilLive(id, deps)) !== null) return { value: folder };
  return { reason: starterStopped() };
}

const startedSession = (live: Live, cliSessionId: string) =>
  live.find(
    (session) => session.sessionId === cliSessionId && session.owner === 'desktop' && !session.spare
  );

async function triggerStart(
  cliSessionId: string,
  folder: string,
  deps: ClaudeDesktopAdapterDeps,
  policy: StarterPolicy
): Promise<Gate<Live>> {
  await writeStartHook(folder, cliSessionId);
  try {
    await deps.sleep(HOOK_RELOAD_MS);
    await writeFile(join(folder, TRIGGER), deps.newId());
    for (let poll = 0; poll < START_POLLS; poll++) {
      await deps.sleep(START_POLL_MS);
      const live = await deps.liveSessions();
      const started = startedSession(live, cliSessionId);
      if (started && (policy !== 'running-starter-only' || started.status !== 'busy'))
        return { value: live };
    }
  } finally {
    await writeStartHook(folder);
  }
  return {
    reason: reject('not_delivered', 'Claude Desktop was asked to start it and did not in time.'),
  };
}

const runStart = (superpipe({})('claude-desktop-start-session') as PipelineAPI)
  .input(['cliSessionId', 'deps', 'policy'])
  .pipe((deps: ClaudeDesktopAdapterDeps) => deps.homeDir, 'deps', 'homeDir')
  .pipe(requireDesktopSendAllowed, 'homeDir', 'result:outcome')
  .pipe(openStarter, ['deps', 'policy'], 'result:outcome')
  .pipe(triggerStart, ['cliSessionId', 'outcome', 'deps', 'policy'], 'result:outcome')
  .pipe((value: Live) => ({ value }), 'outcome', 'outcome')
  .endAsync('outcome') as (
  cliSessionId: string,
  deps: ClaudeDesktopAdapterDeps,
  policy: StarterPolicy
) => Promise<Gate<Live> | Rejected>;

export function createClaudeSessionStarter(
  deps: ClaudeDesktopAdapterDeps
): NonNullable<ClaudeDesktopAdapterDeps['startSession']> {
  let last: Promise<unknown> = Promise.resolve();
  return (cliSessionId, policy) => {
    const run = last.then(async (): Promise<Gate<Live>> => {
      const live = await deps.liveSessions();
      if (startedSession(live, cliSessionId)) return { value: live };
      const outcome = await runStart(cliSessionId, deps, policy);
      return 'ok' in outcome ? { reason: outcome } : outcome;
    });
    last = run.catch(() => {});
    return run.catch((error: unknown) => ({
      reason: reject('not_delivered', error instanceof Error ? error.message : String(error)),
    }));
  };
}
