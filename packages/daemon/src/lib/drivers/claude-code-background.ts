import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { NEO_WORKER_PERMISSION_MODES } from '@hyperneo/shared/types/settings';
import type { SpawnFn } from '../runtime-spawn/types.ts';
import { prepareWorkerOutputs } from '../work-cleanup/output-ownership.ts';
import { workerWorkEnvironment } from '../work-locations.ts';
import { CLAUDE_START_INPUT, runToExit } from './claude-desktop-adapter.ts';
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
import { fileExists } from './file-presence.ts';

export interface ClaudeBackgroundDeps {
  spawn: SpawnFn;
  machine: string;
}

type Gate<T> = { value: T } | { reason: Rejected };
type Ran = Awaited<ReturnType<typeof runToExit>>;

const BackgroundSessionSchema = z.object({
  id: z.string().regex(/^[\w-]+$/),
  kind: z.literal('background'),
  sessionId: z.string(),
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

export async function readBackgroundSessions(
  deps: Pick<ClaudeBackgroundDeps, 'spawn'>
): Promise<Gate<BackgroundSession[]>> {
  const ran = await run(deps, ['agents', '--json', '--all']);
  let output: unknown;
  try {
    output = ran.code === 0 ? JSON.parse(ran.stdout) : null;
  } catch {
    output = null;
  }
  const listed = z.array(z.unknown()).safeParse(output);
  if (!listed.success) return { reason: reject('unreachable', said(ran)) };
  return {
    value: listed.data.flatMap((entry) => {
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
  .pipe(readBackgroundSessions, 'deps', 'result:outcome')
  .pipe(findBackground, ['outcome', 'ref'], 'result:outcome')
  .pipe(
    async (session: BackgroundSession, deps: ClaudeBackgroundDeps) =>
      ranOk(await run(deps, ['rm', session.id])),
    ['outcome', 'deps'],
    'result:outcome'
  )
  .pipe((): Result<WorkArchived> => ({ ok: true, value: { archived: true } }), 'outcome', 'outcome')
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
