import type { Session, SessionConfig } from '@hyperneo/shared';
import { fillPrompt, NEO_ATTENTION_CLONE, NEO_ATTENTION_CLONE_RETURN } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { JobQueueRepository } from '../../../storage/repositories/job-queue-repository.ts';
import { renderAddress } from '../../mailbox/address.ts';
import { handoffPromptToMailbox } from '../../mailbox/handoff.ts';
import { OPERATIONS_MCP_SERVER_NAME } from '../../mcp/built-in-servers.ts';
import { stripRejectedSessionConfig } from '../../session/create-session-config.ts';
import type { CreateSessionParams } from '../../session/session-lifecycle.ts';
import { NEO_CLONE_PREFIX } from '../session-policy.ts';
import type { NeoCloneBatch, NeoRoundTold } from './round-plan.ts';

export const NEO_CLONE_LIMIT = 30 * 60_000;
const PUBLISH_TOOL = `mcp__${OPERATIONS_MCP_SERVER_NAME}__neo_publish`;
const withoutPublish = (config: SessionConfig): SessionConfig => ({
  ...config,
  allowedTools: config.allowedTools?.filter((tool) => tool !== PUBLISH_TOOL),
});

type Running = {
  sessionId: string;
  neoId: string;
  text: string;
  keys: ReadonlySet<string>;
  told: NeoRoundTold[];
  working: boolean;
  ending: boolean;
  timer: ReturnType<typeof setTimeout>;
};
type Claim = { neo: Session; sessionId: string; batch: NeoCloneBatch };

export function createNeoAttentionClone(deps: {
  neo(): Session | null;
  create(params: CreateSessionParams): Promise<string>;
  stop(sessionId: string): Promise<void>;
  failed(error: unknown): void;
  record(told: NeoRoundTold[]): Promise<void>;
  children(parentId: string): Session[];
  close(sessionId: string): Promise<void>;
  jobQueue(): JobQueueRepository;
}) {
  let current: Running | undefined;
  const send = async (to: string, from: string, uuid: string, content: string) => {
    const outcome = await handoffPromptToMailbox({
      to: renderAddress({ kind: 'session', sessionId: to }),
      origin: renderAddress({ kind: 'session', sessionId: from }),
      messageUuid: uuid,
      message: {
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
        inputKind: 'system',
      },
      deliveryMode: 'immediate',
      jobQueue: deps.jobQueue(),
    });
    if (outcome.kind === 'rejected') throw new Error(outcome.reason);
  };
  const end = (sessionId: string) => {
    const running = current?.sessionId === sessionId && !current.ending ? current : undefined;
    if (!running) return;
    running.ending = true;
    clearTimeout(running.timer);
    return running;
  };
  const release = async (running: Running) => {
    await deps.record(running.told).catch(deps.failed);
    if (current === running) current = undefined;
  };
  const retire = async (sessionId: string) => {
    await deps.stop(sessionId).catch(deps.failed);
    await deps.close(sessionId).catch(deps.failed);
  };
  const finish = async (sessionId: string) => {
    const running = end(sessionId);
    if (!running) return;
    await deps.close(sessionId).catch(deps.failed);
    await release(running);
  };
  const halt = async (sessionId: string) => {
    const running = end(sessionId);
    if (!running) return;
    await retire(sessionId);
    await release(running);
    await send(
      running.neoId,
      sessionId,
      `neo-clone-return:${sessionId}`,
      fillPrompt(NEO_ATTENTION_CLONE_RETURN, { round: running.text })
    ).catch(deps.failed);
  };
  const claim = (batch: NeoCloneBatch): { value: Claim } | { reason: null } => {
    const neo = deps.neo();
    if (current || !neo) return { reason: null };
    const sessionId = `${NEO_CLONE_PREFIX}${crypto.randomUUID()}`;
    const timer = setTimeout(() => void halt(sessionId), NEO_CLONE_LIMIT);
    current = {
      sessionId,
      neoId: neo.id,
      text: batch.text,
      keys: new Set(batch.keys),
      told: batch.told,
      working: false,
      ending: false,
      timer,
    };
    return { value: { neo, sessionId, batch } };
  };
  const start = (superpipe({})('neo.attention.clone.start') as PipelineAPI)
    .input(['batch'])
    .pipe(claim, 'batch', 'result:clone')
    .pipe(
      async ({ neo, sessionId }: Claim) => {
        const left = deps
          .children(neo.id)
          .filter(
            (child) =>
              child.id !== sessionId &&
              child.id.startsWith(NEO_CLONE_PREFIX) &&
              child.status !== 'ended'
          );
        for (const child of left) await retire(child.id);
        return null;
      },
      'clone',
      'retired'
    )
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
      ['clone', 'retired'],
      'created'
    )
    .pipe(
      async ({ neo, sessionId, batch }: Claim) => {
        await send(
          sessionId,
          neo.id,
          `neo-clone-brief:${sessionId}`,
          fillPrompt(NEO_ATTENTION_CLONE, { round: batch.text })
        );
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
      if (status === 'processing') current.working = true;
      else if (current.working && (status === 'idle' || status === 'interrupted'))
        void finish(sessionId);
    },
    async dispose() {
      if (current) await halt(current.sessionId);
    },
  };
}
