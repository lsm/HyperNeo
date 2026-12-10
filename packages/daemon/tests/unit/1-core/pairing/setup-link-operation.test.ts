import { expect, test } from 'vitest';
import type { OperationCaller } from '../../../../src/lib/operations/registry';
import { SESSION_DOOR_PRINCIPAL } from '../../../../src/lib/pairing/pairing-operations';
import { createSetupLinkOperation } from '../../../../src/lib/pairing/setup-link-operation';

const unusedLater = {
  generation: async () => null,
  mint: () => 'unused',
  origin: () => 'http://127.0.0.1:9487',
};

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
    async () => 'initial',
    unusedLater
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

test('after the owner exists the CLI gets a later-device link for the current generation', async () => {
  const local: OperationCaller = {
    source: 'mcp',
    principal: SESSION_DOOR_PRINCIPAL,
    device: { kind: 'human', deviceId: 'local-rpc:test' },
  };
  const minted: string[] = [];
  const open = createSetupLinkOperation(
    () => null,
    async () => null,
    {
      generation: async () => 'reset:7',
      mint: (generation) => {
        minted.push(generation);
        return 'later-token';
      },
      origin: () => 'http://127.0.0.1:9487',
    }
  );
  expect(await open.execute({}, local)).toEqual({
    accepted: true,
    url: 'http://127.0.0.1:9487/setup#later-token',
  });
  expect(minted).toEqual(['reset:7']);

  const off = createSetupLinkOperation(
    () => null,
    async () => null,
    {
      ...unusedLater,
      mint: () => {
        throw new Error('must not mint');
      },
    }
  );
  expect(await off.execute({}, local)).toEqual({
    accepted: false,
    reason: 'Terminal approval is off. Approve this browser from a paired device.',
  });
});
