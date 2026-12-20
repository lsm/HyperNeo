import { describe, expect, test } from 'bun:test';
import { RequestTimeoutTracker } from '../../../src/lib/request-timeout-tracker';

const req = (id: string, method = 'space.list') => ({ id, type: 'REQ', method });
const rsp = (requestId: string, method = 'space.list') => ({ requestId, type: 'RSP', method });

describe('RequestTimeoutTracker', () => {
  test('reports a reply that left after the client timeout, once', () => {
    const tracker = new RequestTimeoutTracker(10_000);
    tracker.observe(req('a'), 'in', 0);
    tracker.observe(req('b'), 'in', 0);
    expect(tracker.observe(rsp('b'), 'out', 9_999)).toBeUndefined();
    expect(tracker.observe(rsp('a'), 'out', 12_500)).toEqual({
      method: 'space.list',
      elapsedMs: 12_500,
      answered: true,
    });
    expect(tracker.observe(rsp('a'), 'out', 13_000)).toBeUndefined();
  });

  test('sweeps requests still unanswered after the timeout and reports each once', () => {
    const tracker = new RequestTimeoutTracker(10_000);
    tracker.observe(req('a', 'message.search'), 'in', 0);
    tracker.observe(req('b'), 'in', 5_000);
    expect(tracker.sweep(10_000)).toEqual([
      { method: 'message.search', elapsedMs: 10_000, answered: false },
    ]);
    expect(tracker.sweep(11_000)).toEqual([]);
    expect(tracker.observe(rsp('a', 'message.search'), 'out', 20_000)).toBeUndefined();
  });
});
