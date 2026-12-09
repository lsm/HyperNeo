import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../drivers/types.ts';

export type WaitProbeOccurrence = { sourceId: string; reviewAt: number };

export function waitProbeWorker(todo: NeoTodo, ref: WorkRef | null): WorkRef | null {
  return todo.startedAt !== null &&
    ref &&
    !ref.daemon &&
    (ref.adapter === 'codex-desktop' || ref.adapter === 'claude-desktop')
    ? ref
    : null;
}

export function waitProbeTodoId(sourceId: string): string {
  return sourceId.slice(0, sourceId.lastIndexOf(':'));
}

export function decideWaitProbe(
  todo: NeoTodo | null,
  sourceId: string,
  queued: boolean,
  now: number
) {
  const wait = todo?.wait;
  if (
    todo?.state !== 'blocked' ||
    todo.blockedBy !== 'waiting' ||
    !wait?.probe ||
    `${todo.id}:${wait.since}` !== sourceId ||
    wait.reviewAt === undefined ||
    now >= wait.reviewAt
  )
    return null;
  if (queued) return 'not_due';
  return { digest: sourceId, summary: wait.probe.ask, expiresAt: wait.reviewAt };
}

export function waitProbeExpired(todo: NeoTodo | null, probe: WaitProbeOccurrence, now: number) {
  return now >= probe.reviewAt || decideWaitProbe(todo, probe.sourceId, false, now) === null;
}
