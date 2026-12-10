import type { DaemonAppContext } from '../../../packages/daemon/src/app.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';

export function neoOperationDoor(app: Pick<DaemonAppContext, 'sessionManager'>, sessionId: string) {
  return async (name: string, input: unknown) => {
    const invoke = createOperationMcpHandler(app.sessionManager.getOperationRegistry(), () => ({
      sessionId,
      role: 'neo',
    }));
    const reply = await invoke({ name, input });
    return reply.isError ? { error: reply.content[0].text } : JSON.parse(reply.content[0].text);
  };
}
