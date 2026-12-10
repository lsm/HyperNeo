import type { MessageHub, UnarchiveSessionResponse } from '@hyperneo/shared';
import { z } from 'zod';
import { UnarchiveResultSchema } from '../neo/session-unarchive-operation.ts';
import type { OperationRegistrySource } from '../operations/registry.ts';
import { createOperationRpcHandler } from '../operations/rpc-adapter.ts';
import type { UpgradeIdentity } from '../pairing/upgrade-auth.ts';

export function setupOperationHandlers(
  messageHub: MessageHub,
  registry: OperationRegistrySource,
  deviceOf: (clientId: string) => UpgradeIdentity | null
) {
  const invoke = createOperationRpcHandler(registry, (context) => {
    const device = context.clientId ? deviceOf(context.clientId) : null;
    return device ? { device } : {};
  });
  const unregisterUnarchive = messageHub.onRequest(
    'session.unarchive',
    async (input, context): Promise<UnarchiveSessionResponse> => {
      const { sessionId } = z.object({ sessionId: z.string().min(1) }).parse(input);
      const result = UnarchiveResultSchema.parse(
        await invoke(
          { name: 'neo.session.unarchive', input: { ref: { adapter: 'hyperneo', id: sessionId } } },
          context
        )
      );
      if (!result.ok) return { success: false, reason: result.detail };
      const { worktreeBaseBranch } = result.value;
      return { success: true, ...(worktreeBaseBranch ? { worktreeBaseBranch } : {}) };
    }
  );
  const unregisterInvoke = messageHub.onRequest('operation.invoke', invoke);
  const unregister = () => {
    unregisterUnarchive();
    unregisterInvoke();
  };
  return Object.assign(unregister, { invoke });
}
