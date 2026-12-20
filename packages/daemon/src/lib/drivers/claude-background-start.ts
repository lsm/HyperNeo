import type { ClaudeDesktopAdapterDeps, ClaudeDesktopRecord } from './claude-desktop-adapter.ts';
import { z } from 'zod';
import type { Rejected } from './types.ts';
import { reject } from './work-operations.ts';

const START_TIMEOUT_MS = 30_000;
const LINK_POLLS = 15;
const LINK_POLL_MS = 2_000;
const KEPT_MODES = new Set(['default', 'acceptEdits', 'auto', 'plan', 'dontAsk']);

const BackgroundJobsSchema = z.array(
  z.object({ sessionId: z.string().optional(), kind: z.string().optional() }).passthrough()
);

async function knownBackgroundJob(
  cliSessionId: string,
  spawn: ClaudeDesktopAdapterDeps['spawn'],
  cwd: string
): Promise<boolean> {
  try {
    const listed = spawn(['claude', 'agents', '--json', '--all'], {
      cwd,
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const [text] = await Promise.all([new Response(listed.stdout).text(), listed.exited]);
    const jobs = BackgroundJobsSchema.safeParse(JSON.parse(text));
    return (
      jobs.success &&
      jobs.data.some((job) => job.sessionId === cliSessionId && job.kind === 'background')
    );
  } catch {
    return false;
  }
}

export function backgroundStartArgs(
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
  const cwd = record.originCwd ?? record.cwd;
  if (!cwd || !deps.folderExists(cwd))
    return reject('not_found', `The folder of ${record.title} no longer exists.`);
  const known = await knownBackgroundJob(record.cliSessionId, deps.spawn, cwd);
  const started = deps.spawn(backgroundStartArgs(record, known), {
    cwd,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const code = await Promise.race([
    started.exited.catch(() => -1),
    deps.sleep(START_TIMEOUT_MS).then(() => undefined),
  ]);
  if (code !== 0)
    return reject(
      'not_delivered',
      `Claude Code could not start ${record.title} in the background (${code === undefined ? 'timed out' : `exit ${code}`}).`
    );
  const list = deps.liveSessionsCurrent ?? deps.liveSessions;
  for (let poll = 0; poll < LINK_POLLS; poll++) {
    const session = (await list()).find(
      ({ sessionId, owner, pid }) => sessionId === record.cliSessionId && owner === 'cli' && pid
    );
    const url = session && (await deps.runningLink?.(session));
    if (url) return { state: 'on', url, delivered: false };
    await deps.sleep(LINK_POLL_MS);
  }
  return reject(
    'not_delivered',
    `${record.title} started in the background, but Remote Control gave no link.`
  );
}
