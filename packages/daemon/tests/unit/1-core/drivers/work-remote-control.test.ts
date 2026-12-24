import { expect, test } from 'bun:test';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';

test('work.remoteControl asks the daemon that owns the session', async () => {
  const calls: unknown[] = [];
  const local = { adapter: 'claude-desktop', id: 'worker' };
  const registry = createOperationRegistry(
    createWorkVerbOperations({
      adapters: () => [],
      daemonName: 'local',
      remote: {
        list: () => [{ daemonId: 'peer' }],
        invoke: async (daemon, name, input) => {
          calls.push([daemon, name, input]);
          return { ok: true, value: { state: 'on', delivered: false } };
        },
      },
    })
  );
  const result = await invokeOperation(
    registry,
    'work.remoteControl',
    { ref: { ...local, daemon: 'peer' } },
    { source: 'internal' }
  );
  expect(result).toMatchObject({ kind: 'completed', value: { ok: true } });
  expect(calls).toEqual([['peer', 'work.remoteControl', { ref: local }]]);
});
