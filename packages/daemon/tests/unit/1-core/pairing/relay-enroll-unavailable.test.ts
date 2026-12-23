import { describe, expect, test } from 'bun:test';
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
});
