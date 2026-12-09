import type { Session, SessionConfig } from '@hyperneo/shared';
import { fillPrompt, NEO_ATTENTION_CLONE } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { JobQueueRepository } from '../../../storage/repositories/job-queue-repository.ts';
import { renderAddress } from '../../mailbox/address.ts';
import { handoffPromptToMailbox } from '../../mailbox/handoff.ts';
import { OPERATIONS_MCP_SERVER_NAME } from '../../mcp/built-in-servers.ts';
import { stripRejectedSessionConfig } from '../../session/create-session-config.ts';
import type { CreateSessionParams } from '../../session/session-lifecycle.ts';
import { NEO_CLONE_PREFIX } from '../session-policy.ts';
import type { NeoCloneBatch } from './round-plan.ts';

export const NEO_CLONE_LIMIT = 30 * 60_000;
const PUBLISH_TOOL = `mcp__${OPERATIONS_MCP_SERVER_NAME}__neo_publish`;
const withoutPublish = (config: SessionConfig): SessionConfig => ({
  ...config,
  allowedTools: config.allowedTools?.filter((tool) => tool !== PUBLISH_TOOL),
});

type Running = {
  sessionId: string;
  keys: ReadonlySet<string>;
  working: boolean;
  timer: ReturnType<typeof setTimeout>;
};
type Claim = { neo: Session; sessionId: string; batch: NeoCloneBatch };

export function createNeoAttentionClone(deps: {
  neo(): Session | null;
  create(params: CreateSessionParams): Promise<string>;
  stop(sessionId: string): Promise<void>;
  failed(error: unknown): void;
  jobQueue(): JobQueueRepository;
}) {
  let current: Running | undefined;
  const release = (sessionId: string) => {
    if (current?.sessionId !== sessionId) return;
    clearTimeout(current.timer);
    current = undefined;
  };
  const halt = (sessionId: string) =>
    deps
      .stop(sessionId)
      .catch(deps.failed)
      .finally(() => release(sessionId));
  const claim = (batch: NeoCloneBatch): { value: Claim } | { reason: null } => {
    const neo = deps.neo();
    if (current || !neo) return { reason: null };
    const sessionId = `${NEO_CLONE_PREFIX}${crypto.randomUUID()}`;
    const timer = setTimeout(() => void halt(sessionId), NEO_CLONE_LIMIT);
    current = { sessionId, keys: new Set(batch.keys), working: false, timer };
    return { value: { neo, sessionId, batch } };
  };
  const start = (superpipe({})('neo.attention.clone.start') as PipelineAPI)
    .input(['batch'])
    .pipe(claim, 'batch', 'result:clone')
    .pipe(
      ({ neo, sessionId }: Claim) =>
        deps.create({
          sessionId,
          title: `${neo.title} · 分身`,
          workspacePath: neo.workspacePath,
          detectGit: false,
          worktreeMode: 'direct',
          parentSessionId: neo.id,
          config: withoutPublish(stripRejectedSessionConfig(neo.config)),
        }),
      'clone',
      'created'
    )
    .pipe(
      async ({ neo, sessionId, batch }: Claim) => {
        const outcome = await handoffPromptToMailbox({
          to: renderAddress({ kind: 'session', sessionId }),
          origin: renderAddress({ kind: 'session', sessionId: neo.id }),
          messageUuid: `neo-clone-brief:${sessionId}`,
          message: {
            type: 'user',
            message: {
              role: 'user',
              content: fillPrompt(NEO_ATTENTION_CLONE, { round: batch.text }),
            },
            parent_tool_use_id: null,
            inputKind: 'system',
          },
          deliveryMode: 'immediate',
          jobQueue: deps.jobQueue(),
        });
        if (outcome.kind === 'rejected') throw new Error(outcome.reason);
        return null;
      },
      ['clone', 'created'],
      'clone'
    )
    .endAsync('clone') as (batch: NeoCloneBatch) => Promise<unknown>;
  return {
    state: () => ({ running: !!current, held: current?.keys ?? new Set<string>() }),
    async start(batch: NeoCloneBatch) {
      const sessionId = await start(batch).then(
        () => undefined,
        (error: unknown) => {
          deps.failed(error);
          return current?.sessionId;
        }
      );
      if (sessionId) await halt(sessionId);
    },
    observe(sessionId: string, status: string | undefined) {
      if (current?.sessionId !== sessionId || !status) return;
      if (status !== 'idle') current.working = true;
      else if (current.working) release(sessionId);
    },
    dispose() {
      if (current) void halt(current.sessionId);
    },
  };
}
