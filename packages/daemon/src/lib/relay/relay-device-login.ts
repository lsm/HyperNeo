import { setTimeout as wait } from 'node:timers/promises';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { saveRelayAccount } from './relay-account.ts';

const seconds = z.number().int().positive().max(2_147_483);
const deviceCode = z.object({
  device_code: z.string().min(1),
  user_code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  verification_uri: z.string(),
  expires_in: seconds,
  interval: seconds.default(5),
});
const token = z.object({
  access_token: z.string().min(1).regex(/^\S+$/),
  expires_in: seconds,
  token_type: z.literal('Bearer'),
});
const refusal = z.object({ error: z.string() });
type Login = {
  origin: URL;
  clientId: string;
  directory: string;
  present: (page: string, code: string) => void;
  signal: AbortSignal;
};

async function post(
  origin: URL,
  path: string,
  fields: Record<string, string>,
  signal: AbortSignal
) {
  try {
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      body: new URLSearchParams(fields),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    return { ok: response.ok, body: (await response.json()) as unknown };
  } catch {
    throw new Error('Relay is unavailable. Run hyperneo remote login to retry.');
  }
}

async function authorizeDevice({ origin, clientId, present, signal }: Login) {
  const response = await post(origin, '/oauth/device/code', { client_id: clientId }, signal);
  if (!response.ok) {
    if (refusal.safeParse(response.body).data?.error === 'invalid_client') {
      throw new Error('Relay does not recognize HYPERNEO_RELAY_CLIENT_ID.');
    }
    throw new Error('Relay refused to start sign-in. Run hyperneo remote login to retry.');
  }
  const parsed = deviceCode.safeParse(response.body);
  if (!parsed.success) throw new Error('Relay returned an invalid device code.');
  const code = parsed.data;
  const page = new URL('/oauth/device', origin).href;
  if (code.verification_uri !== page) throw new Error('Relay returned an unexpected sign-in page');
  const issuedAt = performance.now();
  present(page, code.user_code);
  return { code, issuedAt };
}

async function awaitDeviceToken(
  { code, issuedAt }: Awaited<ReturnType<typeof authorizeDevice>>,
  { origin, clientId, signal }: Login
) {
  const deadline = issuedAt + code.expires_in * 1000;
  let interval = code.interval * 1000;
  let nextPoll = issuedAt + interval;
  while (nextPoll <= deadline) {
    await wait(Math.ceil(nextPoll - performance.now()), undefined, { signal });
    const response = await post(
      origin,
      '/oauth/token',
      {
        client_id: clientId,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: code.device_code,
      },
      signal
    );
    if (response.ok) {
      const parsed = token.safeParse(response.body);
      if (!parsed.success) throw new Error('Relay returned an invalid account token.');
      return parsed.data;
    }
    switch (refusal.safeParse(response.body).data?.error) {
      case 'slow_down':
        interval += 5000;
        break;
      case 'authorization_pending':
        break;
      case 'access_denied':
        throw new Error('Relay sign-in was denied. Run hyperneo remote login to try again.');
      case 'expired_token':
        throw new Error('Relay sign-in expired. Run hyperneo remote login to get a new code.');
      default:
        throw new Error('Relay could not complete sign-in. Run hyperneo remote login to retry.');
    }
    nextPoll = performance.now() + interval;
  }
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining > 0) {
    await wait(remaining, undefined, { signal });
  }
  throw new Error('Relay sign-in expired. Run hyperneo remote login to get a new code.');
}

export const loginRelayDevice = (superpipe({})('relay.account.device-login') as PipelineAPI)
  .input('login')
  .pipe(authorizeDevice, 'login', 'authorization')
  .pipe(awaitDeviceToken, ['authorization', 'login'], 'token')
  .pipe(
    (value: z.infer<typeof token>, { origin, directory, signal }: Login) => {
      signal.throwIfAborted();
      return saveRelayAccount(directory, {
        origin: origin.origin,
        accessToken: value.access_token,
        expiresAt: Date.now() + value.expires_in * 1000,
      });
    },
    ['token', 'login'],
    'saved'
  )
  .endAsync('saved') as (login: Login) => Promise<void>;
