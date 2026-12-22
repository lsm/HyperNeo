import { randomUUID } from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { RelaySettingsResult } from '@hyperneo/shared/types/relay-settings';
import type { Database } from '../../storage/database.ts';
import { startLoopbackLogin } from '../connections/loopback-login.ts';
import { getDataDir } from '../data-dir.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { relayAccountToken, saveRelayAccountToken } from './relay-account.ts';
import { relayEnrollmentFor } from './relay-enrollment.ts';

const input = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('start') }),
  z.strictObject({ action: z.literal('cancel'), attempt: z.uuid() }),
]);
type Input = z.infer<typeof input>;
type Reply = RelaySettingsResult;
type Enrollment = NonNullable<ReturnType<typeof relayEnrollmentFor>>;
type Snapshot = {
  kind: 'snapshot';
  local: boolean;
  pending: boolean;
  detail?: string;
  status?: Awaited<ReturnType<Enrollment['status']>>;
};
const failed = 'Relay could not complete sign-in.';
const useCli = 'Run hyperneo remote login on the daemon computer.';

function admit(request: Input, caller: OperationCaller) {
  const local = caller.device?.localBrowser === true;
  return caller.source === 'rpc' &&
    caller.device?.kind === 'human' &&
    (request.action === 'status' || local)
    ? { value: { request, local } }
    : { reason: { kind: 'refused' as const, detail: useCli } };
}

function present(value: Reply | Snapshot): Reply {
  if (value.kind !== 'snapshot') return value;
  const { local, status, pending, detail } = value;
  if (status?.signedIn) {
    const { state } = status.link;
    return {
      kind: 'status',
      local,
      state,
      detail: 'lastError' in status.link ? status.link.lastError : undefined,
    };
  }
  return {
    kind: 'status',
    local,
    state: pending ? 'authorizing' : 'signed-out',
    detail: local ? detail : undefined,
  };
}

type Exchange = {
  relay: Enrollment;
  clientId: string;
  code: string;
  verifier: string;
  redirect: string;
  signal: AbortSignal;
  beginCommit: () => void;
};

const exchange = (superpipe({})('relay.account.exchange') as PipelineAPI)
  .input('grant')
  .pipe(
    ({ relay, clientId, code, verifier, redirect, signal }: Exchange) =>
      fetch(new URL('/oauth/token', relay.origin), {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          code_verifier: verifier,
          redirect_uri: redirect,
        }),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      }),
    'grant',
    'response'
  )
  .pipe(
    async (response: Response) =>
      response.ok
        ? { value: relayAccountToken.parse(await response.json()) }
        : { reason: { ok: false as const, reason: 'token_refused' } },
    'response',
    'result:result'
  )
  .pipe(
    async (token: z.infer<typeof relayAccountToken>, { relay, signal, beginCommit }: Exchange) => {
      await relay.registerAccount(token.access_token, signal);
      await saveRelayAccountToken(getDataDir(), relay.origin, token, beginCommit);
      return { ok: true as const };
    },
    ['result', 'grant'],
    'result'
  )
  .endAsync('result') as (grant: Exchange) => Promise<{ ok: true } | { ok: false; reason: string }>;

export function createRelaySettings(db: Database) {
  let pending: { id: string; cancel(): boolean } | undefined;
  let detail: string | undefined;
  async function run({
    request,
    local,
  }: {
    request: Input;
    local: boolean;
  }): Promise<Reply | Snapshot> {
    const relay = relayEnrollmentFor(db);
    if (request.action === 'cancel' && pending?.id === request.attempt) pending.cancel();
    if (request.action !== 'start') {
      const status = await relay?.status();
      return { kind: 'snapshot', local, pending: !!pending, status, detail };
    }
    const clientId = process.env.HYPERNEO_RELAY_CLIENT_ID?.trim();
    if (relay?.usesTokenFile)
      return { kind: 'refused', detail: 'Relay already uses HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE.' };
    if (!relay || !clientId)
      return { kind: 'refused', detail: 'Relay sign-in is not configured on this daemon.' };
    if (pending && !pending.cancel())
      return { kind: 'refused', detail: 'Relay sign-in is finishing. Wait for it to complete.' };
    const controller = new AbortController();
    const attempt = {
      id: randomUUID(),
      cancel() {
        controller.abort();
        return true;
      },
    };
    pending = attempt;
    detail = undefined;
    try {
      const { origin } = relay;
      const login = await startLoopbackLogin({
        signal: AbortSignal.any([controller.signal, db.gateway.closeSignal]),
        redirect: (port) => `http://127.0.0.1:${port}/callback`,
        authorize: (redirect_uri, { state, challenge }) => {
          const url = new URL('/oauth/authorize', origin);
          url.search = new URLSearchParams({
            client_id: clientId,
            redirect_uri,
            state,
            response_type: 'code',
            code_challenge: challenge,
            code_challenge_method: 'S256',
          }).toString();
          return url;
        },
        exchange: (code, verifier, redirect, _nonce, signal, beginCommit) =>
          exchange({ relay, clientId, code, verifier, redirect, signal, beginCommit }),
      });
      attempt.cancel = login.cancel;
      void login.result.then((result) => {
        if (pending !== attempt) return;
        pending = undefined;
        if (result.ok) {
          void relay.connectAccount();
          return;
        }
        detail =
          result.reason === 'cancelled'
            ? 'The sign-in window was closed.'
            : result.reason === 'expired'
              ? 'Relay sign-in expired.'
              : result.reason === 'token_refused'
                ? 'Relay refused the sign-in.'
                : failed;
      });
      return { kind: 'authorization', attempt: attempt.id, url: login.authorizeUrl };
    } catch {
      if (pending !== attempt) return { kind: 'refused', detail: 'A newer Relay sign-in is open.' };
      pending = undefined;
      detail = failed;
      return { kind: 'refused', detail };
    }
  }

  const execute = (superpipe({})('daemon.relay') as PipelineAPI)
    .input(['request', 'caller'])
    .pipe(admit, ['request', 'caller'], 'result:reply')
    .pipe(run, 'reply', 'outcome')
    .pipe(present, 'outcome', 'reply')
    .endAsync('reply') as (request: Input, caller: OperationCaller) => Promise<Reply>;

  return defineOperation({
    name: 'daemon.relay',
    description: 'Read Relay connection state or sign in from a browser on the daemon computer.',
    policy: { safetyClass: 'human_only', caller: 'local_user' },
    inputSchema: input,
    resultSchema: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('status'),
        local: z.boolean(),
        state: z.enum([
          'signed-out',
          'authorizing',
          'connecting',
          'connected',
          'offline',
          'retrying',
        ]),
        detail: z.string().optional(),
      }),
      z.object({ kind: z.literal('authorization'), attempt: z.uuid(), url: z.string() }),
      z.object({ kind: z.literal('refused'), detail: z.string() }),
    ]),
    execute,
  });
}
