import { describe, expect, test } from 'bun:test';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';

describe('work.remoteControl forwarding', () => {
  test.each([true, false])(
    'checks phone Open support before forwarding (supported = %s)',
    async (supported) => {
      const calls: unknown[] = [];
      const local = { adapter: 'claude-desktop', id: 'worker' };
      const registry = createOperationRegistry(
        createWorkVerbOperations({
          adapters: () => [],
          daemonName: 'local',
          remote: {
            list: () => [{ daemonId: 'peer' }],
            invoke: async (_, name, input) => {
              calls.push([name, input]);
              return name === 'work.adapters'
                ? {
                    ok: true,
                    value: [
                      {
                        id: local.adapter,
                        capabilities: [],
                        ...(supported && { supportsOpenWithoutHelper: true }),
                      },
                    ],
                  }
                : { ok: true, value: { state: 'on', delivered: false } };
            },
          },
        })
      );
      const result = await invokeOperation(
        registry,
        'work.remoteControl',
        { ref: { ...local, daemon: 'peer' }, withoutHelper: true },
        { source: 'internal' }
      );
      expect(result).toMatchObject({
        kind: 'completed',
        value: supported ? { ok: true } : { ok: false, reason: 'unsupported' },
      });
      expect(calls).toEqual(
        supported
          ? [
              ['work.adapters', {}],
              ['work.remoteControl', { ref: local, withoutHelper: true }],
            ]
          : [['work.adapters', {}]]
      );
    }
  );
});
