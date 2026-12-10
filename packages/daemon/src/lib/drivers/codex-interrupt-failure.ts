import type { Result } from './types.ts';
import { reject } from './work-operations.ts';

export function codexInterruptFailure(input: {
  threadId: string;
  turnId: string;
  message: string;
  activeTurnAfter: string | null | undefined;
}): Result<{ stopped: boolean }> {
  const { threadId, turnId, message, activeTurnAfter } = input;
  if (message.includes('thread not found')) {
    return reject(
      'unsupported',
      `Codex Desktop runs thread ${threadId} itself; stop it in the app.`
    );
  }
  return activeTurnAfter === turnId
    ? reject('not_delivered', message)
    : { ok: true, value: { stopped: false } };
}
