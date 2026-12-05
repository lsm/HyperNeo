import type { Database } from '../../storage/index.ts';
import type { NeoTurnContext } from './plan-context-pipeline.ts';

const contexts = new WeakMap<Database['gateway'], NeoTurnContext>();

export function registerNeoTurnContext(db: Database, context: NeoTurnContext): void {
  contexts.set(db.gateway, context);
}

export function neoTurnContext(db: Database): NeoTurnContext {
  const context = () => {
    const value = contexts.get(db.gateway);
    if (!value) throw new Error('Neo turn context is unavailable');
    return value;
  };
  return {
    now: () => context().now(),
    missedReplies: (now) => context().missedReplies?.(now) ?? Promise.resolve([]),
    read: (now) => context().read(now),
    lastShownAt: () => context().lastShownAt(),
    markShown: (at) => context().markShown(at),
  };
}
