import { getDataDir } from '@hyperneo/daemon/lib/data-dir';
import { relayOrigin } from '@hyperneo/daemon/lib/relay/relay-account';
import { loginRelayDevice } from '@hyperneo/daemon/lib/relay/relay-device-login';

export async function runRemoteCommand(args: string[], env: Record<string, string | undefined>) {
  if (args.length !== 1 || args[0] !== 'login') {
    console.error('Usage: hyperneo remote login');
    return 1;
  }
  if (env.HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE) {
    console.error('Relay already uses HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE.');
    return 1;
  }
  const origin = relayOrigin(env.HYPERNEO_RELAY_ORIGIN, env.NODE_ENV === 'test');
  const clientId = env.HYPERNEO_RELAY_CLIENT_ID?.trim();
  if (!origin || !clientId) {
    console.error(
      'Set HYPERNEO_RELAY_ORIGIN and a registered HYPERNEO_RELAY_CLIENT_ID to sign in.'
    );
    return 1;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  try {
    await loginRelayDevice({
      origin,
      clientId,
      directory: env.HYPERNEO_DATA_DIR || getDataDir(),
      present: (page, code) => {
        console.log(`Open ${page} in your browser and enter ${code}.`);
        console.log('Press Ctrl-C to cancel.');
      },
      signal: controller.signal,
    });
    console.log('Signed in to Relay. Create a phone pairing QR to connect.');
    return 0;
  } catch (error) {
    if (controller.signal.aborted) {
      console.error('Relay sign-in cancelled.');
      return 1;
    }
    console.error(error instanceof Error ? error.message : 'Relay sign-in failed.');
    return 1;
  } finally {
    process.off('SIGINT', cancel);
  }
}
