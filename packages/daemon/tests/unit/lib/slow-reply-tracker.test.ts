import { describe, expect, test } from 'bun:test';
import { SlowReplyTracker } from '../../../src/lib/slow-reply-tracker';

const req = (id: string, method = 'space.list') => ({ id, type: 'REQ', method });
const rsp = (requestId: string, method = 'space.list') => ({ requestId, type: 'RSP', method });

describe('SlowReplyTracker', () => {
  test('reports a reply that left after the threshold', () => {
    const tracker = new SlowReplyTracker(10_000);
    tracker.observe(req('a'), 'in', 0);
    tracker.observe(req('b'), 'in', 0);
    expect(tracker.observe(rsp('b'), 'out', 9_999)).toBeUndefined();
    expect(tracker.observe(rsp('a'), 'out', 12_500)).toEqual({
      requestId: 'a',
      method: 'space.list',
      elapsedMs: 12_500,
      answered: true,
    });
    expect(tracker.observe(rsp('a'), 'out', 13_000)).toBeUndefined();
  });

  test('sweeps unanswered requests once, then reports the late reply with the same id', () => {
    const tracker = new SlowReplyTracker(10_000);
    tracker.observe(req('a', 'message.search'), 'in', 0);
    tracker.observe(req('b'), 'in', 5_000);
    expect(tracker.sweep(10_000)).toEqual([
      { requestId: 'a', method: 'message.search', elapsedMs: 10_000, answered: false },
    ]);
    expect(tracker.sweep(11_000)).toEqual([]);
    expect(tracker.observe(rsp('a', 'message.search'), 'out', 20_000)).toEqual({
      requestId: 'a',
      method: 'message.search',
      elapsedMs: 20_000,
      answered: true,
    });
  });
});
