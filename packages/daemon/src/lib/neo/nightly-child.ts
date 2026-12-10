import type { McpHttpServerConfig, Provider } from '@hyperneo/shared';
import type { Thinking } from '@hyperneo/shared/thinking';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../../storage/database.ts';
import type { SessionManager } from '../session/session-manager.ts';
import { sessionUnavailable } from '../session-resolution/session-lookup.ts';
import { isMainNeoBinding } from './binding-roles.ts';
import {
  archiveEndedNeoChild,
  NEO_CHILD_LIMIT,
  neoChildSession,
  sendNeoChildBrief,
} from './child-session.ts';
import { neoDerivedId } from './derived-id.ts';
import { NEO_NIGHTLY_PREFIX, neoCoordinatorBinding } from './session-policy.ts';

type ReviewAttempt = {
  parentId: string;
  runId: string;
  model: string;
  provider: string;
  thinkingLevel?: Thinking;
  brief: string;
};

export const nightlyChildId = (parentId: string, runId: string) =>
  NEO_NIGHTLY_PREFIX + neoDerivedId(JSON.stringify([parentId, runId]));

type Running = {
  launch?: Promise<string>;
  grant?: Awaited<ReturnType<SessionManager['grantNightlyOperationMcp']>>;
  working?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

export function createNightlyChild(
  db: Database,
  sessions: SessionManager,
  failed: (error: unknown) => void
) {
  const active = new Map<string, Running>();
  const retire = async (id: string) => {
    const run = active.get(id);
    active.delete(id);
    clearTimeout(run?.timer);
    await run?.grant?.revoke().catch(failed);
    const child = db.getSession(id);
    if (child && !sessionUnavailable(child.status)) {
      await sessions.updateSession(id, { status: 'ended' });
      void sessions.interruptInMemorySession(id).catch(failed);
      void archiveEndedNeoChild(sessions, id).catch(failed);
    }
  };
  const launch = (superpipe({})('neo.nightly.child.start') as PipelineAPI)
    .input(['attempt', 'id', 'run'])
    .pipe(
      async (attempt: ReviewAttempt, id: string) => {
        const parent = db.getSession(attempt.parentId);
        if (
          !parent ||
          sessionUnavailable(parent.status) ||
          !isMainNeoBinding(neoCoordinatorBinding(db, parent.id))
        )
          throw new Error('A nightly review requires an open root Neo session.');
        if (db.getSession(id)) throw new Error('This nightly review attempt was retired.');
        const params = neoChildSession(parent, id, 'Neo nightly review');
        await sessions.createSession({
          ...params,
          harness: 'sdk',
          config: {
            ...params.config,
            model: attempt.model,
            provider: attempt.provider as Provider,
            providerConfig: undefined,
            fallbackModel: undefined,
            queryMode: 'immediate',
            ...(attempt.thinkingLevel ? { thinkingLevel: attempt.thinkingLevel } : {}),
          },
        });
        const child = db.getSession(id);
        if (child?.config.model !== attempt.model || child.config.provider !== attempt.provider)
          throw new Error('The selected nightly model is unavailable.');
        return id;
      },
      ['attempt', 'id'],
      'child'
    )
    .pipe(
      async (attempt: ReviewAttempt, child: string, run: Running) => {
        run.grant = await sessions.grantNightlyOperationMcp(child);
        await sendNeoChildBrief(
          db.getJobQueueRepo(),
          child,
          attempt.parentId,
          child,
          attempt.brief,
          true
        );
        return child;
      },
      ['attempt', 'child', 'run'],
      'child'
    )
    .endAsync('child') as (attempt: ReviewAttempt, id: string, run: Running) => Promise<string>;

  return {
    start(attempt: ReviewAttempt): Promise<string> {
      const id = nightlyChildId(attempt.parentId, attempt.runId);
      const existing = active.get(id)?.launch;
      if (existing) return existing;
      const run: Running = {};
      active.set(id, run);
      run.launch = launch(attempt, id, run).then(
        (child) => {
          if (active.get(id) === run) {
            run.timer = setTimeout(() => void retire(id).catch(failed), NEO_CHILD_LIMIT);
            run.timer.unref();
          }
          return child;
        },
        async (error: unknown) => {
          await retire(id);
          throw error;
        }
      );
      return run.launch;
    },
    operationServer(id: string): McpHttpServerConfig {
      const grant = active.get(id)?.grant;
      if (!grant) throw new Error('The nightly session has no active scoped operations grant.');
      return {
        type: 'http',
        url: grant.endpoint,
        headers: { Authorization: `Bearer ${grant.bearer}` },
      };
    },
    async observe(id: string, status: string | undefined) {
      const run = active.get(id);
      if (run && status === 'processing') run.working = true;
      if (run?.working && (status === 'idle' || status === 'interrupted')) await retire(id);
    },
    async recover() {
      for (const { id, status } of sessions.listSessions()) {
        if (!id.startsWith(NEO_NIGHTLY_PREFIX)) continue;
        if (status === 'ended') await archiveEndedNeoChild(sessions, id).catch(failed);
        else await retire(id);
      }
    },
    dispose() {
      for (const { timer } of active.values()) clearTimeout(timer);
      active.clear();
    },
  };
}
