import type { Database } from '../../storage/index.ts';
import type { NeoTurnContext } from './plan-context-pipeline.ts';

const contexts = new WeakMap<Database, NeoTurnContext>();

export function registerNeoTurnContext(db: Database, context: NeoTurnContext): void {
  contexts.set(db, context);
}

export function neoTurnContext(db: Database): NeoTurnContext {
  const context = () => {
    const value = contexts.get(db);
    if (!value) throw new Error('Neo turn context is unavailable');
    return value;
  };
  return {
    now: () => context().now(),
    read: (now) => context().read(now),
    lastShownAt: () => context().lastShownAt(),
    markShown: (at) => context().markShown(at),
  };
}
