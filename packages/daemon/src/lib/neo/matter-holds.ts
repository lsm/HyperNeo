type NeoHold = { by: 'neo'; turns: number };
type HelperHold = { by: 'helper'; sessionId: string; since: number };
type MatterHold = NeoHold | HelperHold;
export type MatterChanger = { by: 'neo' } | { by: 'human' } | { by: 'helper'; sessionId: string };

const TAKEN_BACK =
  'Neo has taken this back, or it was never given to you. Leave it and go on with your other items.';

const neoHold = (hold: MatterHold | undefined, turns: number): NeoHold => ({
  by: 'neo',
  turns: hold?.by === 'neo' ? Math.max(hold.turns, turns) : turns,
});

const isHeldBy = (hold: MatterHold | undefined, sessionId: string) =>
  hold?.by === 'helper' && hold.sessionId === sessionId;

const afterNeoTurn = (hold: MatterHold): MatterHold | undefined =>
  hold.by === 'helper' ? hold : hold.turns > 1 ? { by: 'neo', turns: hold.turns - 1 } : undefined;

const afterChangeBy = (changer: MatterChanger, hold: MatterHold | undefined) =>
  changer.by === 'neo'
    ? neoHold(hold, 1)
    : changer.by === 'human' && hold?.by === 'helper'
      ? undefined
      : hold;

export function createNeoMatterHolds(now: () => number = Date.now) {
  const holds = new Map<string, MatterHold>();
  const changes = new Map<string, Promise<void>>();
  const put = (matterId: string, hold: MatterHold | undefined) => {
    if (hold) holds.set(matterId, hold);
    else holds.delete(matterId);
  };

  return {
    holder: (matterId: string) => holds.get(matterId),
    free: (matterId: string) => !holds.has(matterId) && !changes.has(matterId),
    withHelper: (): ReadonlySet<string> =>
      new Set([...holds].flatMap(([matterId, hold]) => (hold.by === 'helper' ? [matterId] : []))),
    give(sessionId: string, matterIds: readonly string[]): string[] {
      const free = [...new Set(matterIds)].filter((id) => !holds.has(id) && !changes.has(id));
      for (const id of free) holds.set(id, { by: 'helper', sessionId, since: now() });
      return free;
    },
    letGo(sessionId: string, matterIds: readonly string[] = [...holds.keys()]) {
      for (const id of matterIds) if (isHeldBy(holds.get(id), sessionId)) holds.delete(id);
    },
    name(matterIds: readonly string[], neoBusy: boolean) {
      for (const id of matterIds) holds.set(id, neoHold(holds.get(id), neoBusy ? 2 : 1));
    },
    read(matterId: string) {
      if (!holds.has(matterId)) holds.set(matterId, neoHold(undefined, 1));
    },
    endNeoTurn() {
      for (const [id, hold] of holds) put(id, afterNeoTurn(hold));
    },
    async change<T>(
      changer: MatterChanger,
      matterIds: readonly string[],
      run: () => Promise<T>
    ): Promise<{ value: T } | { reason: string }> {
      const before = matterIds.map((id) => changes.get(id));
      let finish!: () => void;
      const current = new Promise<void>((resolve) => {
        finish = resolve;
      });
      for (const id of matterIds) {
        put(id, afterChangeBy(changer, holds.get(id)));
        changes.set(id, current);
      }
      try {
        await Promise.all(before);
        if (
          changer.by === 'helper' &&
          !(matterIds.length && matterIds.every((id) => isHeldBy(holds.get(id), changer.sessionId)))
        )
          return { reason: TAKEN_BACK };
        return { value: await run() };
      } finally {
        finish();
        for (const id of matterIds) if (changes.get(id) === current) changes.delete(id);
      }
    },
  };
}
