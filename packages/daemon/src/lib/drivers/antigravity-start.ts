import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoWorkerPermissionMode } from '@hyperneo/shared/types/settings';
import { type AcpDriver, type AcpSession, createAcpTurns, type Gate, within } from './acp-turns.ts';
import { compactAntigravity } from './antigravity-compact.ts';
import {
  AntigravityConfig,
  antigravityIdentity,
  configureAntigravity,
} from './antigravity-configuration.ts';
import { antigravityPermissionOutcome } from './antigravity-permission.ts';
import type { Result, StartRequest, WorkAdapter, WorkRef, WorkSessionFact } from './types.ts';
import { reject } from './work-operations.ts';

const START_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 3_000;
const Init = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({
    sessionCapabilities: z.object({ close: z.object({}), resume: z.object({}).nullish() }),
  }),
});
const NATIVE_MODES: Partial<Record<NeoWorkerPermissionMode, string>> = {
  default: 'default',
  acceptEdits: 'accept-edits',
  auto: 'auto',
};
type Session = AcpSession<z.infer<typeof AntigravityConfig>['configOptions']>;

function saveSession({ transport, id }: Session): Promise<boolean> {
  return within(
    transport.sendRequest('session/close', { sessionId: id }),
    CLOSE_TIMEOUT_MS,
    'Antigravity could not confirm session persistence.'
  ).then(
    (closed) => 'result' in closed,
    () => false
  );
}

async function applySettings(
  { transport, id, options }: Session,
  { model, effort, permissionMode }: Pick<StartRequest, 'model' | 'effort' | 'permissionMode'>
): Promise<Result<Session['options']>> {
  const mode = permissionMode && NATIVE_MODES[permissionMode];
  if (model === undefined && effort === undefined && !mode) return { ok: true, value: options };
  return within(
    configureAntigravity(transport, id, options, { model, effort, mode }),
    START_TIMEOUT_MS,
    'Antigravity session configuration timed out.'
  ).catch(() =>
    reject('unreachable', 'Antigravity could not confirm session configuration.', true)
  );
}

async function closeRefused(
  session: Session,
  configured: Result<Session['options']>
): Promise<Gate<Session>> {
  if (configured.ok) return { value: { ...session, options: configured.value } };
  await saveSession(session);
  await session.close();
  return { reason: configured };
}

const configure = (superpipe({})('antigravity-configure') as PipelineAPI)
  .input(['session', 'request'])
  .pipe(applySettings, ['session', 'request'], 'settings')
  .pipe(closeRefused, ['session', 'settings'], 'result:configured')
  .endAsync('configured') as AcpDriver<Session['options']>['configure'];

export function createAntigravityStart(
  executable: string,
  machine: string,
  adapter: string,
  readOwnedFolder: (id: string) => Promise<string | undefined> = async () => undefined,
  readTurns?: NonNullable<WorkAdapter['readTurns']>,
  writeSession: (session: WorkSessionFact) => void = () => {}
) {
  const compactions = new Map<AbortController, ReturnType<typeof compactAntigravity>>();

  const readSteeredReply = async (id: string, message: string) => {
    if (!readTurns || turns.isClosing()) return undefined;
    try {
      const history = await readTurns(id, undefined, 1, 0);
      const [input, answer] = history?.turns ?? [];
      if (
        input?.role === 'user' &&
        input.textComplete !== false &&
        input.text === message &&
        answer?.role === 'assistant'
      ) {
        return { text: answer.text, cut: answer.textComplete === false };
      }
    } catch {
      return undefined;
    }
  };

  const turns = createAcpTurns<Session['options']>({
    name: 'Antigravity',
    cli: 'Antigravity CLI',
    executable,
    args: ['acp', '--sandbox', '--disable-telemetry'],
    machine,
    adapter,
    clientCapabilities: {},
    startTimeoutMs: START_TIMEOUT_MS,
    resume: {
      method: 'session/resume',
      word: 'resume',
      unsupported: 'This Antigravity CLI does not support ACP resume.',
    },
    signIn: 'Sign in to Antigravity CLI before starting a session.',
    unsupportedProtocol: 'Antigravity must support ACP version 1 session close.',
    steeringBusy: 'An Antigravity steering request is already active.',
    checkSession: 'Check the CLI session before retrying.',
    stopsReadingAtResponse: true,
    releasesPromptBeforeClose: false,
    readOwnedFolder,
    writeSession,
    readCapabilities: (result) => {
      const init = Init.safeParse(result).data;
      return init && { canResume: !!init.agentCapabilities.sessionCapabilities.resume };
    },
    readOptions: (result) => {
      const config = AntigravityConfig.safeParse(result).data;
      return config && { options: config.configOptions };
    },
    identity: antigravityIdentity,
    permission: (params, _commands, mode) => antigravityPermissionOutcome(params, mode),
    configure,
    confirmSaved: async (session) =>
      (await saveSession(session))
        ? undefined
        : 'Antigravity did not confirm saved history. Check the CLI session before retrying.',
    readOutcome: async ({ id, status, failure, message, superseded, streamed }) => {
      if (superseded === undefined)
        return { reply: streamed, endMessage: failure ?? streamed, observed: true };
      const saved =
        superseded !== message && status === 'done'
          ? await readSteeredReply(id, message)
          : undefined;
      const missing = status === 'done' ? 'The saved steering reply is unavailable.' : '';
      return {
        reply: saved?.text ?? '',
        endMessage: failure ?? saved?.text ?? missing,
        observed: !!saved,
        cut: saved?.cut,
      };
    },
  });

  const compactIdle = (ref: WorkRef, cwd: string) =>
    turns.withIdleSession<{ compacted: boolean }>(ref.id, async () => {
      const abort = new AbortController();
      const pending = compactAntigravity(executable, cwd, ref.id, abort.signal);
      compactions.set(abort, pending);
      try {
        return await pending;
      } finally {
        compactions.delete(abort);
      }
    });

  const compact = (superpipe({})('antigravity-compact') as PipelineAPI)
    .input(['ref'])
    .pipe(turns.ownedFolder, 'ref', 'result:compaction')
    .pipe(turns.requireDirectory, 'compaction', 'result:compaction')
    .pipe(compactIdle, ['ref', 'compaction'], 'compaction')
    .endAsync('compaction') as (ref: WorkRef) => ReturnType<typeof compactAntigravity>;

  return {
    ...turns.control,
    permissionModes: ['bypassPermissions', 'acceptEdits', 'auto', 'default'] as const,
    compact,
    async close() {
      const closed = turns.close();
      for (const abort of compactions.keys()) abort.abort();
      await Promise.all([closed, ...compactions.values()]);
    },
  };
}
