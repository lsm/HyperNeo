import { readBackgroundSessions } from './claude-code-background.ts';
import { readClaudeWorkerSandbox } from './claude-native-writes.ts';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  runToExit,
} from './claude-desktop-adapter.ts';
import type { Rejected } from './types.ts';
import { reject } from './work-operations.ts';

const LINK_POLLS = 15;
const LINK_POLL_MS = 2_000;
const KEPT_MODES = new Set([
  'default',
  'acceptEdits',
  'auto',
  'plan',
  'dontAsk',
  'bypassPermissions',
]);

function backgroundStartArgs(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  known: boolean
) {
  const mode = record.permissionMode;
  const resume = ['claude', '--bg', '--resume', record.cliSessionId];
  if (known) return resume;
  return [
    ...resume,
    '--remote-control',
    record.title || record.cliSessionId,
    ...(mode && KEPT_MODES.has(mode) ? ['--permission-mode', mode] : []),
  ];
}

export async function startInBackground(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  deps: Pick<
    ClaudeDesktopAdapterDeps,
    'spawn' | 'folderExists' | 'liveSessions' | 'liveSessionsCurrent' | 'runningLink' | 'sleep'
  >
): Promise<{ state: 'on'; url: string; delivered: false } | Rejected> {
  const cwd = record.cwd ?? record.originCwd;
  if (!cwd || !deps.folderExists(cwd))
    return reject('not_found', `The folder of ${record.title} no longer exists.`);
  const jobs = await readBackgroundSessions(deps);
  if ('reason' in jobs) return jobs.reason;
  const listed = jobs.value.find(({ sessionId }) => sessionId === record.cliSessionId);
  if (listed?.state === 'stopped') {
    const removed = await runToExit(deps, ['claude', 'rm', listed.id], cwd);
    if (removed.code !== 0)
      return reject(
        'not_delivered',
        `Claude Code kept the stopped background job of ${record.title}: ${removed.stderr || `exit ${removed.code}`}`
      );
  }
  const known = !!listed && listed.state !== 'stopped';
  await readClaudeWorkerSandbox(cwd);
  const started = await runToExit(deps, backgroundStartArgs(record, known), cwd);
  if (started.code !== 0)
    return reject(
      'not_delivered',
      `Claude Code could not start ${record.title} in the background: ${started.stderr || `exit ${started.code}`}`
    );
  const job = started.stdout.match(/backgrounded · ([\w-]+)/)?.[1];
  const remove = async (id: string) => {
    await runToExit(deps, ['claude', 'stop', id], cwd);
    await runToExit(deps, ['claude', 'rm', id], cwd);
  };
  if (job && !record.cliSessionId.startsWith(job)) {
    await remove(job);
    return reject(
      'busy',
      `${record.title} is still running or stopping in the background. Tap Open again in a moment.`
    );
  }
  const list = deps.liveSessionsCurrent ?? deps.liveSessions;
  for (let poll = 0; poll < LINK_POLLS; poll++) {
    const session = (await list()).find(
      ({ sessionId, owner, pid }) => sessionId === record.cliSessionId && owner === 'cli' && pid
    );
    const url = session && (await deps.runningLink?.(session));
    if (url) return { state: 'on', url, delivered: false };
    await deps.sleep(LINK_POLL_MS);
  }
  await remove(job ?? record.cliSessionId.slice(0, 8));
  return reject(
    'not_delivered',
    `${record.title} started in the background, but Remote Control gave no link.`
  );
}
