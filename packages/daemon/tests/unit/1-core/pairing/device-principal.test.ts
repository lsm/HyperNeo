import { describe, expect, test } from 'bun:test';
import { ErrorCode, MessageHubHandlerError, type CallContext } from '@hyperneo/shared';
import { z } from 'zod';
import { createOperationRpcHandler } from '../../../../src/lib/operations/rpc-adapter.ts';
import {
  createOperationRegistry,
  defineOperation,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import type { UpgradeIdentity } from '../../../../src/lib/pairing/upgrade-auth.ts';

const context: CallContext = {
  messageId: 'request-1',
  sessionId: 'global',
  method: 'operation.invoke',
  timestamp: 'now',
  clientId: 'socket-1',
};

const echo = (name: string) =>
  defineOperation({
    name,
    description: name,
    inputSchema: z.object({}),
    resultSchema: z.object({ principal: z.string().optional(), kind: z.string().optional() }),
    execute: async (_input, caller: OperationCaller) => ({
      principal: caller.principal,
      kind: caller.device?.kind,
    }),
  });

function connectedAs(device: UpgradeIdentity | null) {
  const handler = createOperationRpcHandler(
    createOperationRegistry(
      [
        'client.list',
        'neo.snapshot',
        'neo.matter.read',
        'schedule.session.list',
        'schedule.reminder.create',
        'session.archive',
        'message.send',
        'work.status',
      ].map(echo)
    ),
    (call) => (call.clientId === 'socket-1' && device ? { device } : {})
  );
  return (name: string) => handler({ name, input: {} }, context);
}

async function refused(pending: unknown, operation: string, kind?: UpgradeIdentity['kind']) {
  const error = await Promise.resolve(pending).then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(MessageHubHandlerError);
  expect((error as MessageHubHandlerError).code).toBe(ErrorCode.HANDLER_ERROR);
  const recipient = kind ? `a paired ${kind} device` : 'this caller';
  expect((error as Error).message).toBe(`Operation ${operation} is not available to ${recipient}`);
}

describe('operation callers from paired devices', () => {
  test('an agent device cannot invoke even a read or pairing operation', async () => {
    const call = connectedAs({ deviceId: 'reader', kind: 'agent' } as UpgradeIdentity);
    for (const name of [
      'neo.matter.read',
      'neo.snapshot',
      'client.list',
      'message.send',
      'work.status',
      'session.archive',
    ]) {
      await refused(call(name), name, 'agent');
    }
  });
  test('an unpaired RPC connection cannot call owner operations', async () => {
    const call = connectedAs(null);
    await refused(call('session.archive'), 'session.archive');
    await refused(call('client.list'), 'client.list');
  });

  test('a paired human device calls everything as the local user and is known by its kind', async () => {
    const call = connectedAs({ deviceId: 'phone', kind: 'human' });
    expect(await call('session.archive')).toEqual({ principal: 'local', kind: 'human' });
  });

  test('a paired relay keeps the reads the push relay makes and nothing else', async () => {
    const call = connectedAs({ deviceId: 'relay', kind: 'relay' });
    expect(await call('neo.snapshot')).toEqual({ principal: 'local', kind: 'relay' });
    expect(await call('neo.matter.read')).toEqual({ principal: 'local', kind: 'relay' });
    expect(await call('client.list')).toEqual({ principal: 'local', kind: 'relay' });
    expect(await call('schedule.session.list')).toEqual({ principal: 'local', kind: 'relay' });
    await refused(call('schedule.reminder.create'), 'schedule.reminder.create', 'relay');
    await refused(call('session.archive'), 'session.archive', 'relay');
  });

  test('a paired daemon keeps the calls daemons make on each other and nothing else', async () => {
    const call = connectedAs({ deviceId: 'imac', kind: 'daemon' });
    expect(await call('message.send')).toEqual({ principal: 'local', kind: 'daemon' });
    expect(await call('work.status')).toEqual({ principal: 'local', kind: 'daemon' });
    await refused(call('client.list'), 'client.list', 'daemon');
    await refused(call('session.archive'), 'session.archive', 'daemon');
  });
});
