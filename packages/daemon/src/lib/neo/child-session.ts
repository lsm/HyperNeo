import type { Session } from '@hyperneo/shared';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import { renderAddress } from '../mailbox/address.ts';
import { handoffPromptToMailbox } from '../mailbox/handoff.ts';
import { stripRejectedSessionConfig } from '../session/create-session-config.ts';
import type { CreateSessionParams } from '../session/session-lifecycle.ts';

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

export async function sendNeoChildBrief(
  jobQueue: JobQueueRepository,
  to: string,
  from: string,
  messageUuid: string,
  content: string,
  once?: boolean
) {
  const outcome = await handoffPromptToMailbox({
    to: renderAddress({ kind: 'session', sessionId: to }),
    origin: renderAddress({ kind: 'session', sessionId: from }),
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
