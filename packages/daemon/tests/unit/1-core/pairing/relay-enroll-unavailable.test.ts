import { describe, expect, test, vi } from 'vitest';
import { Logger } from '../../../../src/lib/logger.ts';
import {
  createRelayDeviceEnrollmentHandler,
  type RelayInvitationIssuer,
} from '../../../../src/lib/relay/relay-enrollment.ts';

const request = () =>
  new Request('http://daemon.example/relay/enroll', {
    method: 'POST',
    headers: {
      host: 'daemon.example',
      'x-forwarded-proto': 'https',
      authorization: 'Bearer device-credential',
    },
  });

describe('createRelayDeviceEnrollmentHandler', () => {
  test.each<[string, RelayInvitationIssuer | undefined]>([
    ['Relay is not configured', undefined],
    ['no invitation is issued', async () => undefined],
  ])('answers relay_unavailable when %s', async (_, issue) => {
    const enroll = createRelayDeviceEnrollmentHandler(
      async () => ({ kind: 'human', deviceId: 'phone-device' }),
      issue
    );
    const response = await enroll({
      request: request(),
      peer: '127.0.0.1',
      allowedHosts: ['daemon.example'],
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'relay_unavailable' });
  });

  test('logs why an invitation could not be issued', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const cause = new Error('Sign in to Relay');
    const enroll = createRelayDeviceEnrollmentHandler(
      async () => ({ kind: 'human', deviceId: 'phone-device' }),
      async () => {
        throw cause;
      }
    );
    const response = await enroll({
      request: request(),
      peer: '127.0.0.1',
      allowedHosts: ['daemon.example'],
    });
    expect(response.status).toBe(503);
    expect(warn).toHaveBeenCalledWith(expect.any(String), cause);
    warn.mockRestore();
  });
});
