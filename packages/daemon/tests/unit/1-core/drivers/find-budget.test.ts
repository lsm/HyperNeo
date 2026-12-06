import { describe, expect, test } from 'bun:test';
import {
  combineFindResults,
  createFindWorkOperation,
  findRemotely,
  fitFindBudget,
} from '../../../../src/lib/drivers/find-operation';
import type { PlaceGroup } from '../../../../src/lib/drivers/types';

function place(name: string, titles: string[]): PlaceGroup {
  const where = { machine: 'imac', folder: `/focus/${name}`, name };
  return {
    place: where,
    lastActivityAt: titles.length,
    openCount: titles.length,
    archivedCount: 0,
    adapters: ['hyperneo'],
    work: titles.map((title, index) => ({
      ref: { adapter: 'hyperneo', id: `${name}-${index}` },
      title,
      worker: {
        id: `${name}-${index}`,
        adapter: 'hyperneo',
        name: title,
        label: `HyperNeo · ${title}`,
      },
      place: where,
      status: 'running',
      lastActivityAt: index,
    })),
  };
}

describe('fitFindBudget', () => {
  test('keeps everything that fits and says nothing was left out', () => {
    const places = [place('a', ['one', 'two'])];
    expect(fitFindBudget(places, 10_000)).toEqual({ places, more: false });
  });

  test('stops adding work at the budget and flags more', () => {
    const places = [place('a', ['x'.repeat(150), 'y'.repeat(150)]), place('b', ['z'])];
    const budget = JSON.stringify([{ ...places[0], work: [places[0].work[0]] }]).length + 5;
    const fitted = fitFindBudget(places, budget);
    expect(fitted.more).toBe(true);
    expect(fitted.places.map((g) => [g.place.name, g.work.length])).toEqual([['a', 1]]);
    expect(JSON.stringify(fitted.places).length).toBeLessThanOrEqual(budget);
  });

  test('cuts a runaway title to 200 characters', () => {
    const input = place('a', ['t'.repeat(5_000)]);
    delete input.work[0].worker;
    const [group] = fitFindBudget([input], 10_000).places;
    expect(group.work[0].title).toBe(`${'t'.repeat(200)}…`);
  });
});

describe('combineFindResults', () => {
  test('flags more when there are more places than the limit', () => {
    const local = { groups: [place('a', ['one']), place('b', ['two'])], unreachable: [] };
    const input = { includeClosed: false, limit: 1, localOnly: false };
    const result = combineFindResults(local, { groups: [], unreachable: [] }, input);
    expect([result.places.length, result.more]).toEqual([1, true]);
    expect(
      combineFindResults(local, { groups: [], unreachable: [] }, { ...input, limit: 5 }).more
    ).toBe(false);
  });

  test('keeps more from an attached daemon that trimmed its reply', async () => {
    const input = { includeClosed: false, limit: 5, localOnly: false };
    const remote = await findRemotely(input, {
      adapters: () => [],
      remote: {
        list: () => [{ daemonId: 'laptop' }],
        invoke: async () => ({ places: [place('a', ['one'])], unreachable: [], more: true }),
      },
    });
    const local = { groups: [], unreachable: [] };
    expect(combineFindResults(local, remote, input).more).toBe(true);
  });
});

describe('work.find paging', () => {
  test('pages through more work than one budget holds, nothing skipped or repeated', () => {
    const titles = (prefix: string) => Array.from({ length: 30 }, (_, i) => `${prefix} ${i}`);
    const local = {
      groups: [place('a', titles('alpha')), place('b', titles('beta')), place('c', [])],
      unreachable: [],
    };
    const none = { groups: [], unreachable: [] };
    const ids: string[] = [];
    const names: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const result = combineFindResults(
        local,
        none,
        { includeClosed: false, limit: 20, localOnly: false, cursor },
        2_000
      );
      expect(JSON.stringify(result.places).length).toBeLessThanOrEqual(2_000);
      for (const group of result.places) {
        if (!names.includes(group.place.name)) names.push(group.place.name);
        ids.push(...group.work.map((work) => work.ref.id));
      }
      cursor = result.cursor;
      expect(result.more).toBe(cursor !== undefined);
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(names).toEqual(['a', 'b', 'c']);
    expect(ids).toEqual([
      ...Array.from({ length: 30 }, (_, i) => `a-${29 - i}`),
      ...Array.from({ length: 30 }, (_, i) => `b-${29 - i}`),
    ]);
  });

  test('a named daemon consumes the peer cursor after the group limit', async () => {
    const groups = Array.from({ length: 51 }, (_, i) => place(`group-${i}`, ['worker']));
    const peer = { groups, unreachable: [] };
    const none = { groups: [], unreachable: [] };
    const find = createFindWorkOperation({
      adapters: () => [],
      remote: {
        list: () => [{ daemonId: 'peer' }],
        invoke: async (_daemon, _name, input) =>
          combineFindResults(peer, none, input as Parameters<typeof combineFindResults>[2]),
      },
    });
    const caller = { source: 'internal', role: 'neo' } as const;
    const input = { daemon: 'peer', includeClosed: true, localOnly: false, limit: 50 };
    const first = await find.execute(input, caller);
    expect(first).toMatchObject({ more: true, cursor: '50.0', places: { length: 50 } });
    const second = await find.execute({ ...input, cursor: '50.0' }, caller);
    expect(second).toMatchObject({
      more: false,
      places: [{ work: [{ ref: { daemon: 'peer' } }] }],
    });
  });

  test('a named peer mirror fault propagates as an operation fault', async () => {
    const find = createFindWorkOperation({
      adapters: () => [],
      remote: {
        list: () => [{ daemonId: 'peer' }],
        invoke: async () => ({ places: [place('a', ['worker'])], unreachable: [] }),
      },
      mirrorProjects: async () => {
        throw new Error('Project mirror failed');
      },
    });
    await expect(
      find.execute(
        { daemon: 'peer', includeClosed: true, localOnly: false, limit: 50 },
        {
          source: 'internal',
          role: 'neo',
        }
      )
    ).rejects.toThrow('Project mirror failed');
  });

  test('gives no cursor when nothing fits, so a caller never repeats the same page', () => {
    const places = [place('a', ['x'.repeat(150)])];
    const fitted = fitFindBudget(places, 10, '0.0');
    expect([fitted.places.length, fitted.more, fitted.cursor]).toEqual([0, true, undefined]);
  });
});
