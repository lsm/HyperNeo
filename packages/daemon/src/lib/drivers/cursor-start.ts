import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoWorkerPermissionMode } from '@hyperneo/shared/types/settings';
import { type AcpSession, createAcpTurns, type Gate, within } from './acp-turns.ts';
import {
  type CursorChanges,
  configureCursor,
  CURSOR_CLIENT_CAPABILITIES,
  CursorConfig,
  cursorIdentity,
  restoreCursor,
} from './cursor-configuration.ts';
import { replyCommandPermission } from './reply-command-permission.ts';
import type { Result, StartRequest, WorkSessionFact } from './types.ts';
import { reject } from './work-operations.ts';

const START_TIMEOUT_MS = 30_000;
const RESTORE_TIMEOUT_MS = 5_000;
const Init = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({ loadSession: z.boolean().optional() }),
});
const Permission = z.object({
  toolCall: z.object({ toolCallId: z.string(), kind: z.string().nullish() }),
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});
type Session = AcpSession<z.infer<typeof CursorConfig>['configOptions']>;

export function cursorPermissionOutcome(
  params: unknown,
  commands: ReadonlyMap<string, string>,
  permissionMode?: NeoWorkerPermissionMode
) {
  const request = Permission.safeParse(params).data;
  const kind = request?.toolCall.kind;
  return replyCommandPermission(
    request?.options ?? [],
    request && kind === 'execute' ? commands.get(request.toolCall.toolCallId) : undefined,
    process.platform,
    permissionMode === 'bypassPermissions' || (permissionMode === 'acceptEdits' && kind === 'edit')
  );
}

async function applySettings(
  { transport, id, options }: Session,
  request: Pick<StartRequest, 'model' | 'effort'>
): Promise<Result<Session['options']>> {
  if (request.model === undefined && request.effort === undefined)
    return { ok: true, value: options };
  const changes: CursorChanges = { applied: [], stopped: false };
  return within(
    configureCursor(transport, id, options, request, changes),
    START_TIMEOUT_MS,
    'Cursor CLI session configuration timed out.'
  ).catch(async () => {
    await within(
      restoreCursor(transport, id, changes),
      RESTORE_TIMEOUT_MS,
      'Cursor CLI session restore timed out.'
    ).catch(() => undefined);
    return reject('unreachable', 'Cursor CLI could not confirm session configuration.', true);
  });
}

async function closeRefused(
  session: Session,
  configured: Result<Session['options']>
): Promise<Gate<Session>> {
  if (configured.ok) return { value: { ...session, options: configured.value } };
  await session.close();
  return { reason: configured };
}

const configure = (superpipe({})('cursor-configure') as PipelineAPI)
  .input(['session', 'request'])
  .pipe(applySettings, ['session', 'request'], 'configured')
  .pipe(closeRefused, ['session', 'configured'], 'configured')
  .endAsync('configured') as (session: Session, request: object) => Promise<Gate<Session>>;

export function createCursorStart(
  executable: string,
  machine: string,
  adapter: string,
  readOwnedFolder: (id: string) => Promise<string | undefined> = async () => undefined,
  writeSession: (session: WorkSessionFact) => void = () => {},
  isArchived: (id: string) => boolean = () => false
) {
  const { control, withIdleSession, close } = createAcpTurns<Session['options']>({
    name: 'Cursor CLI',
    cli: 'Cursor CLI',
    executable,
    args: ['acp'],
    machine,
    adapter,
    clientCapabilities: CURSOR_CLIENT_CAPABILITIES,
    startTimeoutMs: START_TIMEOUT_MS,
    resume: {
      method: 'session/load',
      word: 'load',
      unsupported: 'This Cursor CLI does not support ACP session loading.',
    },
    signIn: 'Sign in to Cursor CLI with cursor-agent login before starting a session.',
    unsupportedProtocol: 'Cursor CLI must support ACP version 1.',
    steeringBusy: 'A Cursor CLI steering request is already active.',
    checkSession: 'Check the session before retrying.',
    stopsReadingAtResponse: false,
    releasesPromptBeforeClose: true,
    readOwnedFolder,
    writeSession,
    readCapabilities: (result) => {
      const init = Init.safeParse(result).data;
      return init && { canResume: !!init.agentCapabilities.loadSession };
    },
    readOptions: (result) => ({ options: CursorConfig.safeParse(result).data?.configOptions }),
    identity: cursorIdentity,
    permission: cursorPermissionOutcome,
    admitResume: (id) =>
      isArchived(id)
        ? reject('not_open', 'Restore this Cursor CLI session first.', true)
        : undefined,
    configure,
    readOutcome: async ({ status, failure = '', streamed }) => {
      const reply = status === 'failed' ? '' : streamed;
      return { reply, endMessage: reply || failure, observed: true };
    },
  });
  return {
    ...control,
    withIdleSession,
    permissionModes: ['bypassPermissions', 'acceptEdits'] as const,
    close,
  };
}
