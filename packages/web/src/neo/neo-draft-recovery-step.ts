export function neoDraftRecoveryStep({
  sessionId,
  settled,
  connected,
  entryId,
  handoff,
}: {
  sessionId: string | null;
  settled: boolean;
  connected: boolean;
  entryId: string | undefined;
  handoff: { id?: string; done: boolean } | null | undefined;
}): { ready: boolean; step: 'none' | 'settle' | 'handoff' | 'wait' | 'recover' } {
  if (!sessionId) return { ready: true, step: 'none' };

  const transferred = handoff && (entryId === undefined || handoff.id === entryId) ? handoff : null;
  const ready = transferred ? transferred.done : entryId === undefined || settled;

  if (settled) return { ready, step: 'none' };
  if (transferred) {
    if (transferred.done) return { ready, step: 'settle' };
    return { ready, step: connected ? 'handoff' : 'wait' };
  }
  if (entryId === undefined) return { ready, step: 'settle' };
  return { ready, step: connected ? 'recover' : 'wait' };
}
