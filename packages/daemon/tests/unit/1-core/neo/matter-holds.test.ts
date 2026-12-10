import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createNeoMatterHolds } from '../../../../src/lib/neo/matter-holds.ts';

const helper = { by: 'helper', sessionId: 'helper-1' } as const;
const neo = { by: 'neo' } as const;
const human = { by: 'human' } as const;
const done = async () => 'done';
const refused = { reason: expect.stringContaining('Neo has taken this back') };

function running() {
  let finish!: () => void;
  const until = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { until, finish };
}

describe('Neo matter holds', () => {
  let holds: ReturnType<typeof createNeoMatterHolds>;
  beforeEach(() => {
    holds = createNeoMatterHolds(() => 500);
  });

  test('gives the helper only the matters Neo does not have', () => {
    holds.name(['named'], false);
    holds.read('read');
    expect(holds.give('helper-1', ['named', 'read', 'free', 'free'])).toEqual(['free']);
    expect(holds.holder('free')).toEqual({ by: 'helper', sessionId: 'helper-1', since: 500 });
    expect(holds.withHelper()).toEqual(new Set(['free']));
    expect(holds.give('helper-2', ['free'])).toEqual([]);
  });

  test("frees Neo's matters when its turn ends", () => {
    holds.name(['login'], false);
    holds.endNeoTurn();
    expect(holds.holder('login')).toBeUndefined();
    expect(holds.give('helper-1', ['login'])).toEqual(['login']);
  });

  test('keeps a matter named during a busy turn until the turn that reads it ends', () => {
    holds.name(['login'], true);
    holds.read('login');
    holds.endNeoTurn();
    expect(holds.give('helper-1', ['login'])).toEqual([]);
    holds.endNeoTurn();
    expect(holds.give('helper-1', ['login'])).toEqual(['login']);
  });

  test("leaves the helper's matters alone when Neo reads them or ends a turn", async () => {
    holds.give('helper-1', ['login']);
    holds.read('login');
    holds.endNeoTurn();
    expect(holds.holder('login')).toMatchObject({ by: 'helper', since: 500 });
    expect(await holds.change(helper, ['login'], done)).toEqual({ value: 'done' });
  });

  test('refuses the helper once Neo is told about the matter', async () => {
    holds.give('helper-1', ['login', 'chart']);
    holds.name(['login'], false);
    expect(await holds.change(helper, ['login'], done)).toEqual(refused);
    expect(await holds.change(helper, ['chart'], done)).toEqual({ value: 'done' });
    expect(holds.withHelper()).toEqual(new Set(['chart']));
  });

  test.each([neo, human])('refuses the helper once $by changes the matter', async (caller) => {
    holds.give('helper-1', ['login']);
    expect(await holds.change(caller, ['login'], done)).toEqual({ value: 'done' });
    let ran = false;
    const late = await holds.change(helper, ['login'], async () => {
      ran = true;
    });
    expect(late).toEqual(refused);
    expect(ran).toBe(false);
    expect(holds.holder('login')?.by).toBe(caller.by === 'neo' ? 'neo' : undefined);
  });

  test("keeps Neo's hold when the human changes the matter", async () => {
    holds.read('login');
    await holds.change(human, ['login'], done);
    expect(holds.give('helper-1', ['login'])).toEqual([]);
  });

  test('refuses the helper a matter it was not given, alone or with one it has', async () => {
    holds.give('helper-1', ['login']);
    expect(await holds.change(helper, ['chart'], done)).toEqual(refused);
    expect(await holds.change(helper, ['login', 'chart'], done)).toEqual(refused);
    expect(await holds.change({ ...helper, sessionId: 'old' }, ['login'], done)).toEqual(refused);
  });

  test("makes Neo wait for the helper's running change and drops its queued one", async () => {
    holds.give('helper-1', ['login']);
    const order: string[] = [];
    const first = running();
    const change = (name: string, until?: Promise<void>) => async () => {
      order.push(`${name} starts`);
      await until;
      order.push(`${name} ends`);
    };
    const helperRuns = holds.change(helper, ['login'], change('helper', first.until));
    await vi.waitFor(() => expect(order).toEqual(['helper starts']));
    const helperQueued = holds.change(helper, ['login'], change('helper again'));
    const neoWaits = holds.change(neo, ['login'], change('neo'));
    await holds.change(neo, ['chart'], change('other matter'));
    expect(order).toEqual(['helper starts', 'other matter starts', 'other matter ends']);
    first.finish();
    expect(await helperRuns).toEqual({ value: undefined });
    expect(await helperQueued).toEqual(refused);
    await neoWaits;
    expect(order.slice(3)).toEqual(['helper ends', 'neo starts', 'neo ends']);
  });

  test('runs changes that share matters in opposite order without blocking each other', async () => {
    const order: string[] = [];
    await Promise.all([
      holds.change(neo, ['a', 'b'], async () => order.push('first')),
      holds.change(human, ['b', 'a', 'a'], async () => order.push('second')),
    ]);
    expect(order).toEqual(['first', 'second']);
  });

  test('a failed change reaches its caller and lets the next one run', async () => {
    const fails = holds.change(neo, ['login'], async () => {
      throw new Error('database busy');
    });
    const next = holds.change(neo, ['login'], done);
    await expect(fails).rejects.toThrow('database busy');
    expect(await next).toEqual({ value: 'done' });
  });

  test('frees what one helper lets go, but not while its change still runs', async () => {
    holds.give('helper-1', ['login', 'chart', 'docs']);
    holds.letGo('helper-1', ['docs']);
    expect(holds.withHelper()).toEqual(new Set(['login', 'chart']));
    const slow = running();
    const change = holds.change(helper, ['login'], () => slow.until);
    holds.letGo('helper-1');
    expect(holds.give('helper-2', ['login', 'chart'])).toEqual(['chart']);
    slow.finish();
    await change;
    expect(holds.give('helper-2', ['login'])).toEqual(['login']);
    holds.letGo('helper-1');
    expect(holds.withHelper()).toEqual(new Set(['login', 'chart']));
  });
});
