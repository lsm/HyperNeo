import type { Session } from '@hyperneo/shared';
import { fillPrompt, NEO_ATTENTION_CLONE } from '@hyperneo/prompts';
import { OPERATIONS_MCP_SERVER_NAME } from '../../mcp/built-in-servers.ts';
import type { CreateSessionParams } from '../../session/session-lifecycle.ts';
import { NEO_CLONE_PREFIX } from '../session-policy.ts';
import type { NeoCloneBatch } from './round-plan.ts';

export const NEO_CLONE_LIMIT = 30 * 60_000;
const PUBLISH_TOOL = `mcp__${OPERATIONS_MCP_SERVER_NAME}__neo_publish`;

type Running = {
  sessionId: string;
  keys: ReadonlySet<string>;
  working: boolean;
  timer: ReturnType<typeof setTimeout>;
};

export function createNeoAttentionClone(deps: {
  neo(): Session | null;
  create(params: CreateSessionParams): Promise<string>;
  brief(sessionId: string, from: string, text: string): Promise<void>;
  stop(sessionId: string): Promise<void>;
  failed(error: unknown): void;
}) {
  let current: Running | undefined;
  const release = (sessionId: string) => {
    if (current?.sessionId !== sessionId) return;
    clearTimeout(current.timer);
    current = undefined;
  };
  return {
    state: () => ({ running: !!current, held: current?.keys ?? new Set<string>() }),
    async start(batch: NeoCloneBatch) {
      const neo = deps.neo();
      if (current || !neo) return;
      const sessionId = `${NEO_CLONE_PREFIX}${crypto.randomUUID()}`;
      const timer = setTimeout(
        () =>
          void deps
            .stop(sessionId)
            .catch(deps.failed)
            .finally(() => release(sessionId)),
        NEO_CLONE_LIMIT
      );
      current = { sessionId, keys: new Set(batch.keys), working: false, timer };
      try {
        await deps.create({
          sessionId,
          title: `${neo.title} · 分身`,
          workspacePath: neo.workspacePath,
          detectGit: false,
          worktreeMode: 'direct',
          parentSessionId: neo.id,
          config: {
            ...neo.config,
            allowedTools: neo.config.allowedTools?.filter((tool) => tool !== PUBLISH_TOOL),
          },
        });
        await deps.brief(sessionId, neo.id, fillPrompt(NEO_ATTENTION_CLONE, { round: batch.text }));
      } catch (error) {
        deps.failed(error);
        release(sessionId);
      }
    },
    observe(sessionId: string, status: string | undefined) {
      if (current?.sessionId !== sessionId || !status) return;
      if (status !== 'idle') current.working = true;
      else if (current.working) release(sessionId);
    },
    dispose() {
      if (current) release(current.sessionId);
    },
  };
}
