import type { Session } from '@hyperneo/shared';
import { fillPrompt, NEO_ATTENTION_CLONE } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { JobQueueRepository } from '../../../storage/repositories/job-queue-repository.ts';
import { neoChildSession, sendNeoChildBrief } from '../child-session.ts';
import type { CreateSessionParams } from '../../session/session-lifecycle.ts';
import type { createNeoMatterHolds } from '../matter-holds.ts';
import { NEO_CLONE_PREFIX } from '../session-policy.ts';
import type { NeoCloneBatch, NeoCloneRecord } from './round-plan.ts';

export const NEO_CLONE_LIMIT = 15 * 60_000;

type Running = {
  sessionId: string;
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
  succeeded(sessionId: string): boolean;
  sessions(): Session[];
  close(sessionId: string): Promise<void>;
  archive(sessionId: string): Promise<void>;
  jobQueue(): JobQueueRepository;
  holds: ReturnType<typeof createNeoMatterHolds>;
  released(): void;
}) {
  let current: Running | undefined;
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
  const finish = async (sessionId: string, stop = true) => {
    const running = end(sessionId);
    if (!running) return;
    if (stop) await deps.stop(sessionId).catch(deps.failed);
    await deps.close(sessionId).catch(deps.failed);
    deps.holds.letGo(sessionId);
    if (current === running) current = undefined;
    deps.released();
    await succeeds(deps.archive(sessionId));
  };
  const claim = (batch: NeoCloneBatch): { value: Claim } | { reason: null } => {
    const neo = deps.neo();
    if (current || !neo) return { reason: null };
    const sessionId = `${NEO_CLONE_PREFIX}${crypto.randomUUID()}`;
    const timer = setTimeout(() => void finish(sessionId), NEO_CLONE_LIMIT);
    current = {
      sessionId,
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
      async ({ neo, sessionId, batch }: Claim) => {
        if (deps.holds.give(sessionId, batch.matters).length < batch.matters.length)
          throw new Error('A matter was taken before the clone started');
        return deps.create(neoChildSession(neo, sessionId, `${neo.title} · 分身`));
      },
      'clone',
      'created'
    )
    .pipe(
      async ({ sessionId, batch }: Claim) => {
        await sendNeoChildBrief(
          deps.jobQueue(),
          sessionId,
          `neo-clone-brief:${sessionId}`,
          batch.content
            ? [
                { type: 'text', text: fillPrompt(NEO_ATTENTION_CLONE, { round: '' }) },
                ...batch.content,
              ]
            : fillPrompt(NEO_ATTENTION_CLONE, { round: batch.text })
        );
        return null;
      },
      ['clone', 'created'],
      'clone'
    )
    .endAsync('clone') as (batch: NeoCloneBatch) => Promise<unknown>;
  return {
    state: () => ({ running: !!current, held: deps.holds.withHelper(), free: deps.holds.free }),
    given: (sessionId: string): NeoCloneRecord | undefined =>
      current?.sessionId === sessionId && !current.ending ? current.done : undefined,
    async start(batch: NeoCloneBatch) {
      const sessionId = await start(batch).then(
        () => undefined,
        (error: unknown) => {
          deps.failed(error);
          return current?.sessionId;
        }
      );
      if (sessionId) await finish(sessionId);
    },
    observe(sessionId: string, status: string | undefined) {
      if (current?.sessionId !== sessionId || !status) return;
      if (status === 'processing') current.working = true;
      else if (current.working && (status === 'idle' || status === 'interrupted'))
        void finish(sessionId, !(status === 'idle' && deps.succeeded(sessionId)));
    },
    async recover() {
      for (const { id, status } of deps.sessions()) {
        if (!id.startsWith(NEO_CLONE_PREFIX) || status === 'archived') continue;
        if (status !== 'ended') await deps.close(id).catch(deps.failed);
        await succeeds(deps.archive(id));
      }
    },
    async dispose() {
      if (current) await finish(current.sessionId);
    },
  };
}
