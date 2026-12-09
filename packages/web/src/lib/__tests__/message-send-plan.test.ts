import { describe, expect, it } from 'vitest';
import { planMessageSend } from '../message-send-plan.ts';

const base = {
  sessionId: 's1',
  content: 'hello',
  deliveryMode: 'immediate' as const,
  isSending: false,
  allowQueue: false,
  archived: false,
  connected: true,
  hubReady: true,
};

describe('planMessageSend', () => {
  it('ignores whitespace content', () => {
    expect(planMessageSend({ ...base, content: '   ' })).toEqual({ kind: 'ignore' });
  });

  it('ignores a busy session when queueing is not allowed', () => {
    expect(planMessageSend({ ...base, isSending: true })).toEqual({ kind: 'ignore' });
  });

  it('sends a busy session when queueing is allowed', () => {
    expect(planMessageSend({ ...base, isSending: true, allowQueue: true }).kind).toBe('send');
  });

  it('rejects archived sessions with the existing text', () => {
    expect(planMessageSend({ ...base, archived: true })).toEqual({
      kind: 'reject',
      error: 'Cannot send messages to archived sessions',
    });
  });

  it('queues for immediate retry when offline', () => {
    expect(planMessageSend({ ...base, connected: false, hubReady: false })).toEqual({
      kind: 'queue',
      label: 'Message: hello',
      payload: { sessionId: 's1', content: 'hello', images: undefined },
      executeImmediately: true,
    });
  });

  it('queues without immediate retry when connected but the hub is missing', () => {
    const plan = planMessageSend({ ...base, hubReady: false });
    expect(plan).toMatchObject({ kind: 'queue', executeImmediately: false });
  });

  it('truncates the queue label at 40 characters with an ellipsis', () => {
    const content = 'a'.repeat(41);
    const plan = planMessageSend({ ...base, content, connected: false });
    expect(plan).toMatchObject({ label: `Message: ${'a'.repeat(40)}…` });
  });

  it('omits immediate delivery mode from the payload', () => {
    const plan = planMessageSend(base);
    expect(plan).toEqual({
      kind: 'send',
      payload: { sessionId: 's1', content: 'hello', images: undefined },
    });
    expect('deliveryMode' in (plan.kind === 'send' ? plan.payload : {})).toBe(false);
  });

  it('keeps a non-immediate delivery mode in the payload', () => {
    expect(planMessageSend({ ...base, deliveryMode: 'defer' })).toMatchObject({
      kind: 'send',
      payload: { deliveryMode: 'defer' },
    });
  });
});
