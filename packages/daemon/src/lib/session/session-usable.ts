import type { Session } from '@hyperneo/shared';
import type { SessionHooks } from '../extensions/contract.ts';

export function assertSessionUsable(hooks: Pick<SessionHooks, 'usable'>, session: Session): void {
  if (hooks.usable?.(session) === false)
    throw new Error(`Session ${session.id} is not resumable — preparation skipped`);
}
