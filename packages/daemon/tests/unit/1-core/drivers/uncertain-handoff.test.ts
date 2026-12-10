import { describe, expect, test } from 'bun:test';
import { uncertainHandoffMessage } from '../../../../src/lib/drivers/uncertain-handoff.ts';
import type { WorkSendUncertainty } from '../../../../src/lib/drivers/work-operations.ts';

const report = (overrides: Partial<WorkSendUncertainty> = {}): WorkSendUncertainty => ({
  id: 'input-1',
  ref: { adapter: 'codex-desktop', id: 'thread-1' },
  from: 'session:origin-neo',
  detail: 'Peer timed out.',
  ...overrides,
});

describe('uncertainHandoffMessage', () => {
  test('the originating session wins over the default Neo', () => {
    const result = uncertainHandoffMessage(report(), 'default-neo');
    expect(result.ok && result.input.to).toBe('origin-neo');
  });

  test('falls back to the default Neo when the report has no session sender', () => {
    const result = uncertainHandoffMessage(report({ from: 'rpc' }), 'default-neo');
    expect(result.ok && result.input.to).toBe('default-neo');
  });

  test('rejects when there is no sender and no default Neo', () => {
    expect(uncertainHandoffMessage(report({ from: 'rpc' }), undefined)).toEqual({
      ok: false,
      error: 'No originating session or default Neo for the uncertainty report.',
    });
  });

  test('says unavailable when no engine completion was recorded', () => {
    const result = uncertainHandoffMessage(report(), 'default-neo');
    expect(result.ok && result.input.text).toContain(
      'Last confirmed engine completion: unavailable.'
    );
  });

  test('gives the last engine completion as an ISO time', () => {
    const at = Date.UTC(2026, 11, 4, 12, 30);
    const result = uncertainHandoffMessage(report({ lastCompletion: at }), 'default-neo');
    expect(result.ok && result.input.text).toContain(
      'Last confirmed engine completion: 2026-12-04T12:30:00.000Z.'
    );
  });

  test('builds the blocked report with a fixed key and Desktop sender', () => {
    expect(uncertainHandoffMessage(report(), 'default-neo')).toEqual({
      ok: true,
      input: {
        to: 'origin-neo',
        kind: 'blocked',
        text: 'Codex Desktop handoff uncertain for thread-1. Peer timed out. Last confirmed engine completion: unavailable. Inspect work.status and the Desktop queue; do not automatically replay or start another writer. Engine completion does not prove this input was consumed.',
        idempotencyKey: 'desktop-send-uncertain:input-1',
        from: 'session:codex-desktop:thread-1',
      },
    });
  });
});
