import { describe, expect, test } from 'bun:test';
import { codexInterruptFailure } from '../../../../src/lib/drivers/codex-interrupt-failure';

describe('codexInterruptFailure', () => {
  const threadId = 'thread-1';
  const turnId = 'turn-1';
  const message = 'turn/interrupt did not receive a reply';

  test('tells the caller to stop an app-owned thread in Codex Desktop', () => {
    expect(
      codexInterruptFailure({
        threadId,
        turnId,
        message: 'turn/interrupt: thread not found: thread-1',
        activeTurnAfter: undefined,
      })
    ).toEqual({
      ok: false,
      reason: 'unsupported',
      detail: 'Codex Desktop runs thread thread-1 itself; stop it in the app.',
    });
  });

  test('returns the interrupt error while the original turn is still active', () => {
    expect(codexInterruptFailure({ threadId, turnId, message, activeTurnAfter: turnId })).toEqual({
      ok: false,
      reason: 'not_delivered',
      detail: message,
    });
  });

  test.each(['turn-2', null])('reports stopped false with active turn %s', (activeTurnAfter) => {
    expect(codexInterruptFailure({ threadId, turnId, message, activeTurnAfter })).toEqual({
      ok: true,
      value: { stopped: false },
    });
  });
});
