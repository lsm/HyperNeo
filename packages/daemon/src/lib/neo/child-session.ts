import type { MessageContent, Session } from '@hyperneo/shared';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import { renderAddress } from '../mailbox/address.ts';
import { handoffPromptToMailbox } from '../mailbox/handoff.ts';
import { stripRejectedSessionConfig } from '../session/create-session-config.ts';
import type { CreateSessionParams } from '../session/session-lifecycle.ts';
import type { SessionManager } from '../session/session-manager.ts';
import { NEO_CLONE_PREFIX, NEO_GOAL_PREFIX, NEO_NIGHTLY_PREFIX } from './session-policy.ts';

export const NEO_CHILD_LIMIT = 30 * 60_000;

export function neoChildSession(
  parent: Session,
  sessionId: string,
  title: string
): CreateSessionParams {
  return {
    sessionId,
    title,
    workspacePath: parent.workspacePath,
    detectGit: false,
    worktreeMode: 'direct',
    parentSessionId: parent.id,
    config: stripRejectedSessionConfig(parent.config),
  };
}

export async function archiveEndedNeoChild(sessions: SessionManager, id: string): Promise<void> {
  const child = [NEO_CLONE_PREFIX, NEO_GOAL_PREFIX, NEO_NIGHTLY_PREFIX].some((prefix) =>
    id.startsWith(prefix)
  );
  if (child && sessions.getSessionFromDB(id)?.status === 'ended')
    await sessions.archiveSessionResources(id, 'work_archive');
}

export async function sendNeoChildBrief(
  jobQueue: JobQueueRepository,
  to: string,
  messageUuid: string,
  content: string | MessageContent[],
  once?: boolean
) {
  const outcome = await handoffPromptToMailbox({
    to: renderAddress({ kind: 'session', sessionId: to }),
    origin: 'system',
    messageUuid,
    message: {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      inputKind: 'system',
    },
    deliveryMode: 'immediate',
    jobQueue,
    once,
  });
  if (outcome.kind === 'rejected') throw new Error(outcome.reason);
}
