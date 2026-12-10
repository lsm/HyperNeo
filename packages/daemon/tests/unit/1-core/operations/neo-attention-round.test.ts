import { describe, expect, test } from 'vitest';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import {
  type HeldNeoAttention,
  type NeoRoundTold,
  planNeoRound,
  type ScannedNeoAttention,
} from '../../../../src/lib/neo/attention/round-plan.ts';

const MINUTE = 60_000;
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
    const condition = scanned('todo.blocked', { subject: { type: 'todo', id: 'documentation' } });
    const first = planNeoRound([progress, urgent], [condition], [], busy, since);
    expect(Buffer.byteLength(first.message!.text)).toBeLessThanOrEqual(4096);
    expect(first.message?.text).toContain(urgent.text);
    expect(first.message?.text).toContain('2 more not shown.');
    expect(first.consume.map(({ id }) => id)).toEqual(['urgent']);
    expect(first.told).toEqual([]);
    const next = planNeoRound([progress], [condition], first.told, idle, since);
    expect(next.consume.map(({ id }) => id)).toEqual(['progress']);
    expect(next.told).toEqual([told(condition, 1)]);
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
      since
    );
    expect(settled.message?.text).toContain('card wait progress');
    expect(settled.message?.text).not.toContain('covered');
    expect(settled.told).toEqual([]);
  });

  test('P2 and P3 can start immediately when settled or idle, and after 30 minutes when busy', () => {
    for (const [rows, scan, history] of [
      [[held('progress', 2)], [], []],
      [[held('one-shot', 3)], [], []],
      [[], [scanned('todo.blocked')], []],
      [[], [scanned('todo.blocked')], [told(scanned('todo.blocked'), 1)]],
    ] as const) {
      const due = history.length ? since + 4 * HOUR : since;
      expect(planNeoRound(rows, scan, history, busy, due + HALF_HOUR).message).toBeNull();
      expect(planNeoRound(rows, scan, history, busy, due + HALF_HOUR + 1).message).toBeTruthy();
      expect(
        planNeoRound(rows, scan, history, { ...busy, settled: true }, due).message
      ).toBeTruthy();
      expect(planNeoRound(rows, scan, history, idle, due).message).toBeTruthy();
    }
    expect(planNeoRound([held('record', 4)], [], [], idle, since + HOUR)).toEqual({
      consume: [],
      told: [],
      message: null,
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
      const history = [{ ...told(item, times, since + MINUTE), since }];
      expect(planNeoRound([], [item], history, idle, due - 1).message).toBeNull();
      expect(planNeoRound([], [item], history, idle, due).told).toEqual([told(item, next, due)]);
    }
    expect(
      planNeoRound([], [once, blocked], [told(once, 1), told(blocked, 3)], idle, since + 48 * HOUR)
        .message
    ).toBeNull();
    const crossKindHistory = planNeoRound([], [once], [told(blocked, 3)], idle, since);
    expect(crossKindHistory.told).toEqual([told(once, 1)]);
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

  test('a stuck item on its second reminder goes to a clone, and Neo only gets a record line', () => {
    const stalled = scanned('todo.stalled', { text: 'Todo "Release" is still stalled' });
    const free = { running: false, held: new Set<string>() };
    const first = planNeoRound([], [stalled], [], idle, since, free);
    expect(first.clone).toBeUndefined();
    expect(first.message?.text).toContain('## P3');

    const due = since + 4 * HOUR;
    const second = planNeoRound([], [stalled], first.told, idle, due, free);
    expect(second.clone?.text).toMatch(/## P3[\s\S]*still stalled \(told 1 time before/);
    expect(second.message?.text).toMatch(/## P4[\s\S]*A clone is handling this: Todo "Release"/);
    expect(second.message?.text).not.toContain('## P3');
    expect(second.told).toEqual([]);
    expect(second.clone?.told).toEqual([told(stalled, 2, due)]);

    const restarted = planNeoRound([], [stalled], first.told, idle, due + HOUR, free);
    expect(restarted.clone?.keys).toEqual(second.clone?.keys);

    const third = planNeoRound([], [stalled], second.clone!.told, idle, due + 48 * HOUR, free);
    expect(third.clone).toBeUndefined();

    const other = scanned('todo.stalled', {
      subject: { type: 'todo', id: 'other' },
      text: 'Todo "Other" is still stalled',
    });
    const otherSecond = planNeoRound([], [other], [told(other, 1)], idle, due, free);
    expect(otherSecond.clone?.keys).not.toEqual(second.clone?.keys);
    expect(otherSecond.message?.uuid).not.toBe(second.message?.uuid);
  });

  test.each([
    ['only Neo may do it', scanned('neo.turn_list', { neoOnly: true })],
    ['it is not about a todo', scanned('driver.health', { subject: { type: 'driver', id: 'x' } })],
  ])('a second reminder stays with Neo when %s', (_name, item) => {
    const free = { running: false, held: new Set<string>() };
    const plan = planNeoRound([], [item], [told(item, 1)], idle, since + 24 * HOUR, free);
    expect(plan.clone).toBeUndefined();
    expect(plan.message?.text).toContain('## P3');
  });

  test('a handed held note stays pending for the clone, its items are skipped, and new second reminders wait', () => {
    const changes = { kind: 'todo.blocked', repeats: true };
    const history = [told(scanned('todo.blocked'), 1)];
    const free = { running: false, held: new Set<string>() };
    const handed = planNeoRound(
      [held('still blocked', 3, changes)],
      [],
      history,
      idle,
      since,
      free
    );
    expect(handed.consume).toEqual([]);
    expect(handed.clone?.consume.map(({ id }) => id)).toEqual(['still blocked']);
    const keys = new Set(handed.clone?.keys);
    expect(keys.size).toBe(1);

    const later = held('blocked again', 3, changes);
    const holding = planNeoRound([later], [], history, idle, since, { running: true, held: keys });
    expect(holding).toEqual({ consume: [], told: [], message: null });

    const other = held('other blocker', 3, { ...changes, subject: { type: 'todo', id: 'other' } });
    const otherHistory = [{ ...history[0], subject: other.subject }];
    const waiting = planNeoRound([other], [], otherHistory, idle, since, {
      running: true,
      held: keys,
    });
    expect(waiting).toEqual({ consume: [], told: [], message: null });
    const after = planNeoRound([other], [], otherHistory, idle, since, free);
    expect(after.clone?.text).toContain('other blocker');
  });
});
