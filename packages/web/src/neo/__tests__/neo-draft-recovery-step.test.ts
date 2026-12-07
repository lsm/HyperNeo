import { describe, expect, it } from 'vitest';
import { neoDraftRecoveryStep } from '../neo-draft-recovery-step.ts';

const input = {
  sessionId: 'neo:session',
  settled: false,
  connected: true,
  entryId: 'draft',
  handoff: null,
};

describe('neoDraftRecoveryStep', () => {
  it('is ready with no session', () => {
    expect(neoDraftRecoveryStep({ ...input, sessionId: null, entryId: undefined })).toEqual({
      ready: true,
      step: 'none',
    });
  });

  it('settles with no buffered entry', () => {
    expect(neoDraftRecoveryStep({ ...input, entryId: undefined })).toEqual({
      ready: true,
      step: 'settle',
    });
  });

  it.each([
    { done: true, connected: false, ready: true, step: 'settle' },
    { done: false, connected: true, ready: false, step: 'handoff' },
    { done: false, connected: false, ready: false, step: 'wait' },
  ])('chooses $step for a matching handoff', ({ done, connected, ready, step }) => {
    expect(neoDraftRecoveryStep({ ...input, connected, handoff: { id: 'draft', done } })).toEqual({
      ready,
      step,
    });
  });

  it.each([
    { connected: true, step: 'recover' },
    { connected: false, step: 'wait' },
  ])('chooses $step for a buffered entry', ({ connected, step }) => {
    expect(neoDraftRecoveryStep({ ...input, connected })).toEqual({ ready: false, step });
  });

  it('keeps a handoff after its buffered entry disappears', () => {
    expect(
      neoDraftRecoveryStep({ ...input, entryId: undefined, handoff: { id: 'draft', done: false } })
    ).toEqual({ ready: false, step: 'handoff' });
  });

  it('recovers a new entry in place of a previous handoff', () => {
    expect(neoDraftRecoveryStep({ ...input, handoff: { id: 'previous', done: true } })).toEqual({
      ready: false,
      step: 'recover',
    });
  });

  it('takes no further action after settling and leaves readiness to an active handoff', () => {
    expect(neoDraftRecoveryStep({ ...input, settled: true })).toEqual({
      ready: true,
      step: 'none',
    });
    expect(
      neoDraftRecoveryStep({ ...input, settled: true, handoff: { id: 'draft', done: false } })
    ).toEqual({ ready: false, step: 'none' });
  });
});
