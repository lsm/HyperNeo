import { describe, expect, test } from 'vitest';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import {
  type HeldNeoAttention,
  type NeoRoundTold,
  planNeoRound,
  type ScannedNeoAttention,
} from '../../../../src/lib/neo/attention/round-plan.ts';

const MINUTE = 60_000;
const WAIT = 10 * MINUTE;
const HALF_HOUR = 30 * MINUTE;
const HOUR = 60 * MINUTE;
const since = Date.UTC(2026, 11, 7, 16);
const idle = { busy: false, settled: false };
const busy = { busy: true, settled: false };
const subject = { type: 'todo', id: 'release' };

function held(
  id: string,
  level: HeldNeoAttention['level'],
  changes: Partial<HeldNeoAttention> = {}
): HeldNeoAttention {
  return {
    id,
    version: { jobId: id, payloadHash: 'original' },
    subject,
    kind: 'worker.question',
    text: id,
    since,
    heldAt: since,
    covered: false,
    level,
    ...changes,
  };
}

function scanned(kind: string, changes: Partial<ScannedNeoAttention> = {}): ScannedNeoAttention {
  return {
    kind,
    subject,
    text: kind,
    since,
    covered: false,
    ladder: NEO_ATTENTION_KINDS.find((item) => item.id === kind)?.ladder,
    ...changes,
  };
}

function told(item: ScannedNeoAttention, times: number, toldAt = since): NeoRoundTold {
  return { kind: item.kind, subject: item.subject, since: item.since, times, toldAt };
}

describe('planNeoRound', () => {
  test('P1 is determined by current eligible rows even on a busy sweep', () => {
    const question = held('answer me', 1);
    const progress = held('work finished', 2);
    const record = held('settings changed', 4);
    const plan = planNeoRound([progress, record, question], [], [], busy, since);
    expect(plan.message?.text).toMatch(
      /P1[\s\S]*answer me[\s\S]*P2[\s\S]*work finished[\s\S]*P4[\s\S]*settings changed/
    );
    expect(plan.consume.map((row) => row.id).sort()).toEqual([
      'answer me',
      'settings changed',
      'work finished',
    ]);
  });

  test('a full page leaves omitted holds and scanned episodes for the next round', () => {
    const urgent = held('urgent', 1, { text: '🚀'.repeat(800) });
    const progress = held('progress', 2, { text: 'Build ready. '.repeat(100) });
    const condition = scanned('todo.unworked', { subject: { type: 'todo', id: 'documentation' } });
    const first = planNeoRound([progress, urgent], [condition], [], busy, since);
    expect(Buffer.byteLength(first.message!.text)).toBeLessThanOrEqual(4096);
    expect(first.message?.text).toContain(urgent.text);
    expect(first.message?.text).toContain('2 more not shown.');
    expect(first.consume.map(({ id }) => id)).toEqual(['urgent']);
    expect(first.told).toEqual([]);
    const next = planNeoRound([progress], [condition], first.told, idle, since + WAIT);
    expect(next.consume.map(({ id }) => id)).toEqual(['progress']);
    expect(next.told).toEqual([told(condition, 1, since + WAIT)]);
  });

  test('a single oversized line makes progress without breaking a Unicode character', () => {
    const urgent = held('urgent', 1, { text: `Check this: ${'🚀'.repeat(2000)}` });
    const plan = planNeoRound([urgent], [], [], busy, since);
    expect(Buffer.byteLength(plan.message!.text)).toBeLessThanOrEqual(4096);
    expect(plan.message!.text).toMatch(/Check this: (?:🚀)+… \[truncated\]$/u);
    expect(plan.consume.map(({ id }) => id)).toEqual(['urgent']);
  });

  test('card coverage is per line, including with a P1 trigger and no outgoing message', () => {
    const covered = held('covered question', 1, { covered: true });
    const supported = held('card wait progress', 2, {
      kind: 'turn.report',
      covered: true,
      cardWaitProgress: true,
    });
    const other = held('covered non-report', 2, { covered: true, cardWaitProgress: true });
    const trigger = { ...busy, p1: true };
    const coveredScan = scanned('todo.blocked', { covered: true });
    const quiet = planNeoRound([covered, supported, other], [coveredScan], [], trigger, since);
    expect(quiet.message).toBeNull();
    expect(quiet.consume.map((row) => row.id).sort()).toEqual([
      'covered non-report',
      'covered question',
    ]);
    const settled = planNeoRound(
      [covered, supported, other],
      [coveredScan],
      [],
      { ...trigger, settled: true },
      since + WAIT
    );
    expect(settled.message?.text).toContain('card wait progress');
    expect(settled.message?.text).not.toContain('covered');
    expect(settled.told).toEqual([]);
  });

  test('held and scanned progress wait ten minutes even on settle', () => {
    for (const [rows, scan, history] of [
      [[held('progress', 2)], [], []],
      [[held('one-shot', 3)], [], []],
      [[], [scanned('todo.unworked')], []],
      [[], [scanned('todo.blocked')], [told(scanned('todo.blocked'), 1)]],
    ] as const) {
      const due = history.length ? since + 4 * HOUR : since;
      for (const trigger of [busy, idle, { ...busy, settled: true }]) {
        const early = planNeoRound(rows, scan, history, trigger, due + WAIT - 1);
        expect(early.message).toBeNull();
        expect(early.nextWakeAt).toBe(due + WAIT);
        expect(planNeoRound(rows, scan, history, trigger, due + WAIT).message).toBeTruthy();
      }
    }
    expect(planNeoRound([held('record', 4)], [], [], idle, since + HOUR)).toEqual({
      consume: [],
      told: [],
      message: null,
      waiting: [],
    });
  });

  test('P1 leaves both kinds of P3 pending for its own subject only', () => {
    const p1 = held('urgent question', 1);
    const p3 = held('held escalation', 3);
    const condition = scanned('todo.stalled');
    const other = scanned('todo.stalled', {
      subject: { type: 'ask', id: subject.id },
      text: 'other subject with the same ID',
    });
    const plan = planNeoRound([p3, p1], [condition, other], [], busy, since);
    expect(plan.consume.map((row) => row.id)).toEqual([p1.id]);
    expect(plan.told).toEqual([told(other, 1)]);
    expect(plan.message?.text).toContain(other.text);
    expect(plan.message?.text).not.toContain(p3.text);
    const next = planNeoRound([p3], [condition], [], idle, since);
    expect(next.consume.map((row) => row.id)).toEqual([p3.id]);
    expect(next.told).toEqual([told(condition, 1)]);
    expect(next.message?.text).toContain(p3.text);
    expect(planNeoRound([], [], [], idle, since).message).toBeNull();
  });

  test('repeating held P3 lines count one tell per episode in a round', () => {
    const changes = { kind: 'todo.blocked', repeats: true };
    const first = held('initial blocker', 3, changes);
    const repeat = held('repeated blocker', 3, changes);
    const record = planNeoRound([first, repeat], [], [], idle, since);
    expect(record.message?.text.match(/told 0 times/g)).toHaveLength(2);
    expect(record.told).toEqual([told(scanned('todo.blocked'), 1)]);
    const next = planNeoRound(
      [held('still blocked', 3, changes)],
      [],
      record.told,
      idle,
      since + HOUR
    );
    expect(next.message?.text).toContain('told 1 time before this round');
    expect(next.told).toEqual([told(scanned('todo.blocked'), 2, since + HOUR)]);
  });

  test('the existing ladders, one-shot conditions and recurring steps have different repeat limits', () => {
    const blocked = scanned('todo.blocked');
    const once = scanned('model-routing.line_held');
    const step = scanned('neo.turn_list', { subject: { type: 'step', id: subject.id } });
    const newEpisode = { ...blocked, since: since + MINUTE };
    for (const [item, times, due, next] of [
      [blocked, 1, since + 4 * HOUR, 2],
      [blocked, 2, since + 24 * HOUR, 3],
      [step, 3, since + MINUTE + HALF_HOUR, 4],
      [newEpisode, 3, newEpisode.since, 1],
    ] as const) {
      const at = next === 1 ? due : due + WAIT;
      const history = [{ ...told(item, times, since + MINUTE), since }];
      expect(planNeoRound([], [item], history, idle, at - 1).message).toBeNull();
      expect(planNeoRound([], [item], history, idle, at).told).toEqual([told(item, next, at)]);
    }
    expect(
      planNeoRound([], [once, blocked], [told(once, 1), told(blocked, 3)], idle, since + 48 * HOUR)
        .message
    ).toBeNull();
    const crossKindHistory = planNeoRound([], [once], [told(blocked, 3)], idle, since + WAIT);
    expect(crossKindHistory.told).toEqual([told(once, 1, since + WAIT)]);
  });

  test('renders separate rows under the same subject and derives identity from versions and episode counts', () => {
    const question = held('Where should it ship?', 1);
    const second = held('Who needs to approve?', 1);
    const condition = scanned('todo.blocked', { subject: { type: 'todo', id: 'another' } });
    const rows = [question, second];
    const now = since + 4 * HOUR;
    const first = planNeoRound(rows, [condition], [told(condition, 1)], idle, now).message;
    expect(first?.text.match(/todo release/g)).toHaveLength(1);
    expect(first?.text).toContain(question.text);
    expect(first?.text).toContain(second.text);
    expect(first?.text).toMatch(/told 1 time[\s\S]*2026-12-07T16:00:00.000Z/);
    expect(
      planNeoRound([second, question], [condition], [told(condition, 1)], busy, now + MINUTE)
        .message
    ).toEqual(first);

    const replaced = { ...question, version: { ...question.version, payloadHash: 'replaced' } };
    expect(
      planNeoRound([replaced, second], [condition], [told(condition, 1)], idle, now).message?.uuid
    ).not.toBe(first?.uuid);
    expect(
      planNeoRound(rows, [condition], [told(condition, 2)], idle, since + 24 * HOUR).message?.uuid
    ).not.toBe(first?.uuid);
  });

  const nobody = { running: false, held: new Set<string>(), free: () => true };
  const stuck = (id: string, matterId: string | undefined, changes = {}) =>
    scanned('todo.stalled', {
      subject: { type: 'todo', id },
      text: `Todo "${id}" is still stalled`,
      ...(matterId && { matterId }),
      chore: true,
      ...changes,
    });

  test('a stuck item on its second reminder goes to a helper, and Neo is not woken for it', () => {
    const stalled = stuck('Release', 'launch');
    const first = planNeoRound([], [stalled], [], idle, since, nobody);
    expect(first.clone).toBeUndefined();
    expect(first.message?.text).toContain('## P3');
    expect(first.matters).toEqual(['launch']);

    const due = since + 4 * HOUR + WAIT;
    const second = planNeoRound([], [stalled], first.told, idle, due, nobody);
    expect(second.clone?.text).toMatch(/## P3[\s\S]*still stalled \(told 1 time before/);
    expect(second.clone?.matters).toEqual(['launch']);
    expect(second.matters).toEqual([]);
    expect(second.message).toBeNull();
    expect(second.told).toEqual([]);
    expect(second.clone?.told).toEqual([told(stalled, 2, due)]);

    const third = planNeoRound([], [stalled], second.clone!.told, idle, due + 48 * HOUR, nobody);
    expect(third.clone).toBeUndefined();

    const other = stuck('Other', 'docs');
    const otherSecond = planNeoRound([], [other], [told(other, 1)], idle, due, nobody);
    expect(otherSecond.clone?.uuid).not.toBe(second.clone?.uuid);
  });

  test('a handed held note stays pending for the clone, and new second reminders wait', () => {
    const changes = { kind: 'todo.blocked', repeats: true, matterId: 'launch', chore: true };
    const history = [told(scanned('todo.blocked'), 1)];
    const rows = [held('still blocked', 3, changes)];
    const handed = planNeoRound(rows, [], history, idle, since + WAIT, nobody);
    expect(handed.consume).toEqual([]);
    expect(handed.clone?.consume.map(({ id }) => id)).toEqual(['still blocked']);

    const other = held('other blocker', 3, {
      ...changes,
      subject: { type: 'todo', id: 'other' },
      matterId: 'docs',
    });
    const otherHistory = [{ ...history[0], subject: other.subject }];
    const running = { ...nobody, running: true, held: new Set(['launch']) };
    const waiting = planNeoRound([other], [], otherHistory, idle, since, running);
    expect(waiting).toMatchObject({ consume: [], told: [], message: null });
    expect(waiting.clone).toBeUndefined();
    expect(waiting.nextWakeAt).toBe(since + WAIT);
    const overdue = planNeoRound([other], [], otherHistory, idle, since + WAIT, running);
    expect(overdue.message).toBeNull();
    expect(overdue.clone).toBeUndefined();
    expect(overdue.nextWakeAt).toBeUndefined();
    const after = planNeoRound([other], [], otherHistory, idle, since + WAIT, nobody);
    expect(after.clone?.text).toContain('other blocker');
  });

  test('a scanned item is handed to the helper as a row to store, with the time it fell due', () => {
    const stalled = stuck('Release', 'launch');
    const due = since + 4 * HOUR + WAIT;
    const plan = planNeoRound([], [stalled], [told(stalled, 1)], idle, due + MINUTE, nobody);
    const { kind, subject: about, text } = stalled;
    expect(plan.clone?.store).toEqual([{ kind, subject: about, since, text, heldAt: due - WAIT }]);
  });

  test('an item a helper left unreported comes back once, even under an open card', () => {
    const stalled = stuck('Release', 'launch');
    const row = held('row', 3, { ...stalled, repeats: true, handed: 1, covered: true });
    const due = since + 4 * HOUR + WAIT;
    const history = [told(stalled, 1)];
    const taken = { ...nobody, free: () => false };
    const toNeo = planNeoRound([row], [stalled], history, idle, due, taken);
    expect(toNeo.message?.text.match(/still stalled/g)).toHaveLength(1);
    expect(toNeo.message?.text).toContain(
      'a helper had this and stopped before reporting; read the todo and its worker first'
    );
    expect(toNeo.consume.map(({ id }) => id)).toEqual(['row']);
    expect(toNeo.told).toEqual([told(stalled, 2, due)]);

    const again = planNeoRound([row], [stalled], history, idle, due, nobody);
    expect(again.clone?.consume.map(({ id }) => id)).toEqual(['row']);
    expect(again.clone?.store).toEqual([]);
    expect(again.clone?.text).toContain('a helper had this');
    expect(again.message).toBeNull();
  });

  test('an item that came back unfinished from two helpers goes to Neo', () => {
    const stalled = stuck('Release', 'launch');
    const row = held('row', 3, { ...stalled, repeats: true, handed: 2 });
    const due = since + 4 * HOUR + WAIT;
    const plan = planNeoRound([row], [stalled], [told(stalled, 1)], idle, due, nobody);
    expect(plan.clone).toBeUndefined();
    expect(plan.message?.text).toMatch(/## P3[\s\S]*still stalled[\s\S]*a helper had this/);
    expect(plan.consume.map(({ id }) => id)).toEqual(['row']);
  });

  test('a row that waits does not hide a later episode of the same item', () => {
    const earlier = stuck('Release', 'launch');
    const row = held('row', 3, { ...earlier, repeats: true, handed: 1 });
    const later = { ...earlier, since: since + HOUR, text: 'Stalled again' };
    const now = since + 4 * HOUR;
    const taken = { ...nobody, free: () => false };
    const plan = planNeoRound([row], [later], [told(earlier, 1)], idle, now, taken);
    expect(plan.message?.text).toMatch(/Stalled again[\s\S]*still stalled/);
    expect(plan.told).toEqual([told(later, 1, now)]);
  });

  test("nothing about a helper's matter goes out, while other matters still do", () => {
    const state = {
      running: true,
      held: new Set(['launch']),
      free: (id: string) => id !== 'launch',
    };
    const report = held('second report', 2, { matterId: 'launch' });
    const elsewhere = held('other report', 2, { matterId: 'docs' });
    const stalled = stuck('Release', 'launch');
    const plan = planNeoRound(
      [report, elsewhere],
      [stalled],
      [told(stalled, 1)],
      idle,
      since + WAIT,
      state
    );
    expect(plan.message?.text).toContain('other report');
    expect(plan.message?.text).not.toMatch(/second report|Release/);
    expect(plan.consume.map(({ id }) => id)).toEqual(['other report']);
    expect(plan.matters).toEqual(['docs']);
  });

  test("a P1 brings Neo everything waiting on the helper's matter, even while Neo is busy", () => {
    const state = { running: true, held: new Set(['launch']), free: () => false };
    const report = held('earlier report', 2, { matterId: 'launch' });
    const failed = held('worker failed', 1, {
      matterId: 'launch',
      subject: { type: 'todo', id: 'other' },
    });
    const stalled = stuck('Release', 'launch');
    const due = since + 4 * HOUR + WAIT;
    const history = [told(stalled, 1)];
    const plan = planNeoRound([report, failed], [stalled], history, busy, due, state);
    expect(plan.message?.text).toMatch(
      /P1[\s\S]*worker failed[\s\S]*P2[\s\S]*earlier report[\s\S]*P3[\s\S]*Release/
    );
    expect(plan.clone).toBeUndefined();
    expect(plan.matters).toEqual(['launch']);
  });

  test('a covered P1 does not end the hold', () => {
    const state = { running: true, held: new Set(['launch']), free: () => false };
    const question = held('asked already', 1, { matterId: 'launch', covered: true });
    const report = held('earlier report', 2, { matterId: 'launch' });
    expect(planNeoRound([question, report], [], [], idle, since, state).message).toBeNull();
  });

  test.each([
    ['Neo has the matter', stuck('Release', 'launch'), []],
    ['it belongs to no matter', stuck('Release', undefined), []],
    ['only Neo may do it', stuck('Release', 'launch', { chore: false }), []],
    [
      'it is not about a todo',
      stuck('Release', 'launch', { subject: { type: 'ask', id: 'launch' } }),
      [],
    ],
    [
      'the same round tells Neo about the matter',
      stuck('Release', 'launch'),
      [held('worker done', 2, { matterId: 'launch', subject: { type: 'todo', id: 'other' } })],
    ],
  ])('a second reminder stays with Neo when %s', (name, stalled, rows) => {
    const state = { ...nobody, free: () => name !== 'Neo has the matter' };
    const due = since + 4 * HOUR + WAIT;
    const plan = planNeoRound(rows, [stalled], [told(stalled, 1)], idle, due, state);
    expect(plan.clone).toBeUndefined();
    expect(plan.message?.text).toMatch(/## P3[\s\S]*Release/);
  });

  const report = (id: string, matterId = id, changes: Partial<HeldNeoAttention> = {}) =>
    held(id, 2, {
      kind: 'worker.report',
      subject: { type: 'todo', id },
      matterId,
      chore: true,
      ...changes,
    });
  const reports = (count: number) =>
    Array.from({ length: count }, (_, index) => report(`report ${index + 1}`));
  const ids = (rows: { id: string }[] | undefined) => rows?.map(({ id }) => id);

  test('five minutes or six new chores cannot start a helper or Neo', () => {
    for (const trigger of [busy, idle, { ...idle, helperOnly: true }]) {
      for (const count of [1, 6]) {
        const rows = reports(count);
        for (const age of [0, 5 * MINUTE, WAIT - 1]) {
          const plan = planNeoRound(rows, [], [], trigger, since + age, nobody);
          expect(plan.clone).toBeUndefined();
          expect(plan.message).toBeNull();
          expect(plan.nextWakeAt).toBe(since + WAIT);
        }
        const plan = planNeoRound(rows, [], [], trigger, since + WAIT, nobody);
        expect(plan.clone?.consume).toHaveLength(count);
        expect(plan.message).toBeNull();
      }
    }
  });

  test('a full stream of questions shares the first eligible round with the oldest overdue event', () => {
    const large = '🚀'.repeat(1500);
    const oldest = held('z', 2, { kind: 'external.event', text: 'Oldest ' + large });
    const newer = held('a', 2, {
      kind: 'external.event',
      heldAt: since + 1,
      text: 'Newer ' + large,
    });
    const questions = [2, 1, 0].map((i) =>
      held('q' + i, 1, { kind: 'worker.report', heldAt: since + i, text: 'Question ' + i + large })
    );
    for (const age of [WAIT - 1, WAIT, WAIT + 1]) {
      const plan = planNeoRound([newer, oldest, ...questions], [], [], busy, since + age);
      const text = plan.message!.text;
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
      expect(text).toContain('Question 0');
      expect(text).not.toContain('�');
      if (age < WAIT) {
        expect(text).not.toContain('Oldest');
        expect(plan.nextWakeAt).toBe(since + WAIT);
      } else {
        expect(text).toMatch(/Question 0[\s\S]*Oldest 🚀[\s\S]*3 more not shown/u);
        expect(plan.message?.content ?? []).toContainEqual({ type: 'text', text: oldest.text });
        expect(ids(plan.consume)).toEqual(['q0', 'z']);
      }
    }
  });

  test('the helper gets the five chores that are not on the matter Neo works on', () => {
    const neos = ['a', 'b', 'c'].map((id) => report(id, 'launch'));
    const state = { ...nobody, free: (id: string) => id !== 'launch' };
    const plan = planNeoRound([...neos, ...reports(5)], [], [], busy, since + WAIT, state);
    expect(ids(plan.clone?.consume)).toEqual(ids(reports(5)));
    expect(plan.consume).toHaveLength(3);
  });

  test('while a helper runs, a backlog on other matters goes to Neo as usual', () => {
    const running = { ...nobody, running: true };
    const rows = reports(6);
    expect(planNeoRound(rows, [], [], idle, since + WAIT, running).consume).toHaveLength(6);
    expect(planNeoRound(rows, [], [], busy, since, running)).toMatchObject({
      consume: [],
      message: null,
    });
  });

  test('a matter with something only Neo may do stays with Neo', () => {
    const rows = [...reports(6), held('choose one', 2, { matterId: 'report 1' })];
    const plan = planNeoRound(rows, [], [], busy, since + WAIT, nobody);
    expect(plan.clone?.matters).not.toContain('report 1');
    expect(plan.clone?.consume).toHaveLength(5);
  });

  test("a helper's sentence for the record waits while a fresh helper has its matter", () => {
    const sentence = held('Helper: done', 4, { kind: 'helper.report', matterId: 'report 1' });
    const elsewhere = held('Helper: also done', 4, { kind: 'helper.report', matterId: 'docs' });
    const question = held('answer me', 1, { matterId: 'docs' });
    const rows = [...reports(6), sentence, elsewhere, question];
    const plan = planNeoRound(rows, [], [], busy, since, nobody);
    expect(plan.clone?.consume).toHaveLength(6);
    expect(plan.message?.text).toMatch(/answer me[\s\S]*also done/);
    expect(plan.matters).toEqual(['docs']);
  });

  test('a chore that came back from two helpers neither counts nor goes out again', () => {
    const back = report('back', 'launch', { handed: 2 });
    expect(planNeoRound([back], [], [], busy, since + 6 * MINUTE, nobody).clone).toBeUndefined();
    expect(ids(planNeoRound([back], [], [], idle, since + WAIT, nobody).consume)).toEqual(['back']);
  });

  test('the helper gets a long report whole, with its files', () => {
    const files = { type: 'text' as const, text: '{"handoffFiles":["log"]}' };
    const text = `Start ${'long '.repeat(1500)}end`;
    const row = report('long', 'launch', { text, workerReport: true, details: [files] });
    const { clone } = planNeoRound([row], [], [], busy, since + HOUR, nobody);
    expect(clone?.content).toEqual(expect.arrayContaining([{ type: 'text', text }, files]));
  });
});
