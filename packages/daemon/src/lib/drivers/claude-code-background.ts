import { mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { archiveSession, getSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { NEO_WORKER_PERMISSION_MODES } from '@hyperneo/shared/types/settings';
import type { SpawnFn } from '../runtime-spawn/types.ts';
import { prepareWorkerOutputs } from '../work-cleanup/output-ownership.ts';
import { workerWorkEnvironment } from '../work-locations.ts';
import { CLAUDE_START_INPUT, locateClaudeTranscript, runToExit } from './claude-desktop-adapter.ts';
import { claudeProjectsRoot, claudeTranscriptCwd } from './claude-feed.ts';
import { autoModeRefusal, claudeModelArgs } from './claude-runtime-identity.ts';
import { selectLocalStartFolder, workerOpeningMessage } from './start-folder.ts';
import type {
  ArchiveAdmission,
  Rejected,
  Result,
  StartRequest,
  WorkArchived,
  WorkRef,
  WorkStarted,
} from './types.ts';
import { reject } from './work-operations.ts';
import { readFeedPrefix } from './work-feed.ts';
import { fileExists } from './file-presence.ts';

export interface ClaudeBackgroundDeps {
  spawn: SpawnFn;
  machine: string;
  startedByUs?: (ref: WorkRef) => Promise<boolean>;
}

type Gate<T> = { value: T } | { reason: Rejected };
type Ran = Awaited<ReturnType<typeof runToExit>>;

const BackgroundSessionSchema = z.object({
  id: z.string().regex(/^[\w-]+$/),
  kind: z.literal('background'),
  sessionId: z.string(),
  cwd: z.string().optional(),
  state: z.string().optional(),
});
type BackgroundSession = z.infer<typeof BackgroundSessionSchema>;

const NOT_BACKGROUND =
  'Only sessions started with claude --bg can be stopped or archived from outside; this one runs in its own terminal or is gone.';

const run = (deps: Pick<ClaudeBackgroundDeps, 'spawn'>, args: string[], cwd = homedir()) =>
  runToExit(deps, ['claude', ...args], cwd).catch(
    (error: unknown): Ran => ({ code: -1, stdout: '', stderr: String(error) })
  );

const said = (ran: Ran) => ran.stderr || ran.stdout || `claude exited with ${ran.code}.`;

async function readClaudeAgents(
  deps: Pick<ClaudeBackgroundDeps, 'spawn'>
): Promise<Gate<unknown[]>> {
  const ran = await run(deps, ['agents', '--json', '--all']);
  let output: unknown;
  try {
    output = ran.code === 0 ? JSON.parse(ran.stdout) : null;
  } catch {
    output = null;
  }
  const listed = z.array(z.unknown()).safeParse(output);
  if (!listed.success) return { reason: reject('unreachable', said(ran)) };
  return { value: listed.data };
}

export async function readBackgroundSessions(
  deps: Pick<ClaudeBackgroundDeps, 'spawn'>
): Promise<Gate<BackgroundSession[]>> {
  const listed = await readClaudeAgents(deps);
  if ('reason' in listed) return listed;
  return {
    value: listed.value.flatMap((entry) => {
      const session = BackgroundSessionSchema.safeParse(entry);
      return session.success ? [session.data] : [];
    }),
  };
}

async function selectFolder(
  request: StartRequest,
  deps: ClaudeBackgroundDeps
): Promise<Gate<string>> {
  const refusal = autoModeRefusal(request.model, request.permissionMode);
  if (refusal) return { reason: { ...reject('unsupported_model', refusal), notSent: true } };
  const selected = await selectLocalStartFolder(
    request,
    {
      machine: deps.machine,
      homeDir: homedir(),
      folderExists: fileExists,
      makeFolder: mkdir,
    },
    'Claude Code needs a local workspace.'
  );
  return 'reason' in selected ? { reason: { ...selected.reason, notSent: true } } : selected;
}

async function launch(
  folder: string,
  request: StartRequest,
  deps: ClaudeBackgroundDeps
): Promise<Gate<string>> {
  if (!request.todoId) await prepareWorkerOutputs(folder);
  const ran = await run(
    deps,
    [
      '--bg',
      '-n',
      request.sessionTitle ?? request.title,
      '--remote-control',
      request.sessionTitle ?? request.title,
      ...claudeModelArgs(request),
      ...(request.permissionMode ? ['--permission-mode', request.permissionMode] : []),
      '--settings',
      JSON.stringify({ env: workerWorkEnvironment(folder, request.todoId) }),
      '--',
      await workerOpeningMessage(request, folder),
    ],
    folder
  );
  const shortId = ran.code === 0 ? ran.stdout.match(/backgrounded · ([\w-]+)/)?.[1] : undefined;
  if (shortId) return { value: shortId };
  return { reason: reject('not_delivered', said(ran), ran.code === 1 || undefined) };
}

function findStarted(sessions: BackgroundSession[], shortId: string): Gate<BackgroundSession> {
  const session = sessions.find((listed) => listed.id === shortId);
  return session
    ? { value: session }
    : {
        reason: reject(
          'unreachable',
          `Claude Code started ${shortId} but does not list it; check claude agents.`
        ),
      };
}

const startClaudeBackground = (superpipe({})('claude-code-start') as PipelineAPI)
  .input(['request', 'deps'])
  .pipe(selectFolder, ['request', 'deps'], 'result:outcome')
  .pipe((folder: string) => folder, 'outcome', 'folder')
  .pipe(launch, ['folder', 'request', 'deps'], 'result:outcome')
  .pipe((shortId: string) => shortId, 'outcome', 'shortId')
  .pipe(readBackgroundSessions, 'deps', 'result:outcome')
  .pipe(findStarted, ['outcome', 'shortId'], 'result:outcome')
  .pipe(
    (
      session: BackgroundSession,
      folder: string,
      request: StartRequest,
      deps: ClaudeBackgroundDeps
    ): Result<WorkStarted> => ({
      ok: true,
      value: {
        ref: { adapter: 'claude-code', id: session.sessionId },
        title: request.sessionTitle ?? request.title,
        place: { machine: deps.machine, folder, name: basename(folder) },
        status: 'running',
        lastActivityAt: Date.now(),
        receipt: { executionId: session.sessionId, inputId: CLAUDE_START_INPUT },
        ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}),
      },
    }),
    ['outcome', 'folder', 'request', 'deps'],
    'outcome'
  )
  .endAsync('outcome') as (
  request: StartRequest,
  deps: ClaudeBackgroundDeps
) => Promise<Result<WorkStarted>>;

function findBackground(sessions: BackgroundSession[], ref: WorkRef): Gate<BackgroundSession> {
  const session = sessions.find((listed) => listed.sessionId === ref.id);
  return session ? { value: session } : { reason: reject('unsupported', NOT_BACKGROUND) };
}

const ranOk = (ran: Ran): Gate<true> =>
  ran.code === 0 ? { value: true } : { reason: reject('unreachable', said(ran)) };

const stopClaudeBackground = (superpipe({})('claude-code-stop') as PipelineAPI)
  .input(['ref', 'deps'])
  .pipe(readBackgroundSessions, 'deps', 'result:outcome')
  .pipe(findBackground, ['outcome', 'ref'], 'result:outcome')
  .pipe(
    (session: BackgroundSession) =>
      session.state === 'stopped'
        ? { reason: { ok: true, value: { stopped: false } } }
        : { value: session },
    'outcome',
    'result:outcome'
  )
  .pipe(
    async (session: BackgroundSession, deps: ClaudeBackgroundDeps) =>
      ranOk(await run(deps, ['stop', session.id])),
    ['outcome', 'deps'],
    'result:outcome'
  )
  .pipe(
    (): Result<{ stopped: boolean }> => ({ ok: true, value: { stopped: true } }),
    'outcome',
    'outcome'
  )
  .endAsync('outcome') as (
  ref: WorkRef,
  deps: ClaudeBackgroundDeps
) => Promise<Result<{ stopped: boolean }>>;

const AgentIdentity = z.object({ sessionId: z.string() });
const ArchiveMarker = z.object({ archived: z.literal(true) });

async function archiveFolder(cwd: string): Promise<string | null> {
  if (!isAbsolute(cwd)) return null;
  try {
    return await realpath(cwd);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return cwd;
    throw error;
  }
}

async function archiveBackgroundTranscript(
  agents: unknown[],
  ref: WorkRef,
  deps: ClaudeBackgroundDeps
): Promise<Result<WorkArchived>> {
  const matches = agents.filter(
    (agent) => AgentIdentity.safeParse(agent).data?.sessionId === ref.id
  );
  const job = BackgroundSessionSchema.safeParse(matches[0]).data;
  if (matches.length > 1 || (matches.length === 1 && !job))
    return reject('unsupported', NOT_BACKGROUND);
  if (!job && !(await deps.startedByUs?.(ref))) return reject('unsupported', NOT_BACKGROUND);
  if (!z.uuid().safeParse(ref.id).success)
    return reject('not_found', 'Claude Code needs a full session ID to archive its transcript.');

  try {
    const path = await locateClaudeTranscript(claudeProjectsRoot(), {
      cliSessionId: ref.id,
      cwd: job?.cwd,
    });
    if (!path) return reject('not_found', 'No saved Claude Code transcript.');
    const cwd = claudeTranscriptCwd(await readFeedPrefix(path), ref.id);
    const dir = await archiveFolder(cwd);
    if (!dir)
      return reject('invalid_place', 'The Claude Code transcript folder could not be verified.');
    if (job?.cwd && (await archiveFolder(job.cwd)) !== dir)
      return reject('invalid_place', 'The Claude Code job folder did not match the transcript.');
    const options = { dir };
    const info = await getSessionInfo(ref.id, options);
    if (info?.sessionId !== ref.id || !info.cwd || (await archiveFolder(info.cwd)) !== dir)
      return reject('invalid_place', 'The Claude Code SDK could not verify the session folder.');

    if (info.archived !== true) await archiveSession(ref.id, options);
    const marker = await readFile(join(dirname(path), ref.id, 'archived.json'), 'utf8');
    if (
      !ArchiveMarker.safeParse(JSON.parse(marker)).success ||
      (await getSessionInfo(ref.id, options))?.archived !== true
    )
      return reject('unreachable', 'Claude Code did not confirm the transcript archive.');
    if (job) {
      const removed = ranOk(await run(deps, ['rm', job.id]));
      if ('reason' in removed) return removed.reason;
    }
    return { ok: true, value: { archived: true } };
  } catch (error) {
    return reject('unreachable', error instanceof Error ? error.message : String(error));
  }
}

const archiveClaudeBackground = (superpipe({})('claude-code-archive') as PipelineAPI)
  .input(['ref', 'admit', 'deps'])
  .pipe(
    async (admit: ArchiveAdmission): Promise<Gate<true>> => {
      const refused = await admit();
      return refused ? { reason: refused } : { value: true };
    },
    'admit',
    'result:outcome'
  )
  .pipe(readClaudeAgents, 'deps', 'result:outcome')
  .pipe(archiveBackgroundTranscript, ['outcome', 'ref', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  admit: ArchiveAdmission,
  deps: ClaudeBackgroundDeps
) => Promise<Result<WorkArchived>>;

export const claudeBackgroundVerbs = (deps: ClaudeBackgroundDeps) => ({
  permissionModes: NEO_WORKER_PERMISSION_MODES,
  start: (request: StartRequest) => startClaudeBackground(request, deps),
  stop: (ref: WorkRef) => stopClaudeBackground(ref, deps),
  archive: (ref: WorkRef, admit: ArchiveAdmission) => archiveClaudeBackground(ref, admit, deps),
});
