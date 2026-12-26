import type { Session } from '@hyperneo/shared';

export function spaceSessionOwnership(
  session: Session,
  spaceId: string | undefined
): 'space-task' | 'space-agent' | undefined {
  if (session.id.includes(':task:')) return 'space-task';
  return spaceId && !session.worktree ? 'space-agent' : undefined;
}
