import { expect, test } from 'vitest';
import type { OperationCaller } from '../../../../src/lib/operations/registry';
import { SESSION_DOOR_PRINCIPAL } from '../../../../src/lib/pairing/pairing-operations';
import { createSetupLinkOperation } from '../../../../src/lib/pairing/setup-link-operation';

test('only the local session socket credential can receive the setup link', async () => {
  const local: OperationCaller = {
    source: 'mcp',
    principal: SESSION_DOOR_PRINCIPAL,
    device: { kind: 'human', deviceId: 'local-rpc:test' },
  };
  const open = createSetupLinkOperation(
    () => ({
      token: 'fixture',
      window: 'initial',
      path: 'unused',
      origin: 'http://127.0.0.1:9487',
    }),
    async () => 'initial'
  );

  expect(await open.execute({}, local)).toEqual({
    accepted: true,
    url: 'http://127.0.0.1:9487/setup#fixture',
  });
  for (const caller of [
    { ...local, source: 'rpc' as const, principal: 'local' },
    { ...local, device: { kind: 'human' as const, deviceId: 'browser' } },
    { ...local, device: undefined },
  ]) {
    expect(await open.execute({}, caller)).toEqual({
      accepted: false,
      reason: 'Local daemon credential required.',
    });
  }
});
