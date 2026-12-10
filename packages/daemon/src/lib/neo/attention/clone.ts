import type { Session } from '@hyperneo/shared';
import { fillPrompt, NEO_ATTENTION_CLONE, NEO_ATTENTION_CLONE_RETURN } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { JobQueueRepository } from '../../../storage/repositories/job-queue-repository.ts';
import { NEO_CHILD_LIMIT, neoChildSession, sendNeoChildBrief } from '../child-session.ts';
import type { CreateSessionParams } from '../../session/session-lifecycle.ts';
import { NEO_CLONE_PREFIX } from '../session-policy.ts';
import type { NeoCloneBatch, NeoCloneRecord } from './round-plan.ts';

export const NEO_CLONE_LIMIT = NEO_CHILD_LIMIT;

type Running = {
  sessionId: string;
  neoId: string;
  text: string;
  keys: ReadonlySet<string>;
  done: NeoCloneRecord;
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
  record(done: NeoCloneRecord): Promise<void>;
  succeeded(sessionId: string): boolean;
  children(parentId: string): Session[];
  close(sessionId: string): Promise<void>;
  archive(sessionId: string): Promise<void>;
  jobQueue(): JobQueueRepository;
}) {
  let current: Running | undefined;
  const send = (to: string, from: string, uuid: string, content: string) =>
    sendNeoChildBrief(deps.jobQueue(), to, from, uuid, content);
  const end = (sessionId: string) => {
    const running = current?.sessionId === sessionId && !current.ending ? current : undefined;
    if (!running) return;
    running.ending = true;
    clearTimeout(running.timer);
    return running;
  };
  const succeeds = (work: Promise<unknown>) =>
    work.then(
      () => true,
      (error: unknown) => {
        deps.failed(error);
        return false;
      }
    );
  const release = async (running: Running) => {
    const recorded = await succeeds(deps.record(running.done));
    if (current === running) current = undefined;
    return recorded;
  };
  const retire = async (sessionId: string) => {
    await deps.stop(sessionId).catch(deps.failed);
    await deps.close(sessionId).catch(deps.failed);
  };
  const finish = async (sessionId: string) => {
    const running = end(sessionId);
    if (!running) return;
    await deps.close(sessionId).catch(deps.failed);
    if (await release(running)) await succeeds(deps.archive(sessionId));
  };
  const halt = async (sessionId: string) => {
    const running = end(sessionId);
    if (!running) return;
    await retire(sessionId);
    const recorded = await release(running);
    const returned = await succeeds(
      send(
        running.neoId,
        sessionId,
        `neo-clone-return:${sessionId}`,
        fillPrompt(NEO_ATTENTION_CLONE_RETURN, { round: running.text })
      )
    );
    if (recorded && returned) await succeeds(deps.archive(sessionId));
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
      done: { told: batch.told, consume: batch.consume },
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
        for (const child of left) {
          await retire(child.id);
          await succeeds(deps.archive(child.id));
        }
        return null;
      },
      'clone',
      'retired'
    )
    .pipe(
      ({ neo, sessionId }: Claim) =>
        deps.create(neoChildSession(neo, sessionId, `${neo.title} · 分身`)),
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
        void (status === 'idle' && deps.succeeded(sessionId) ? finish : halt)(sessionId);
    },
    async dispose() {
      if (current) await halt(current.sessionId);
    },
  };
}
