import { expect, test } from 'bun:test';
import { planSessionDoorCall } from '../../../../src/lib/messaging/session-door.ts';

test('the hyperneo usage command reaches usage.query with its whole range', () => {
  const input = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z', bucket: 'day' };
  expect(planSessionDoorCall({ sender: 'cli', name: 'usage.query', input })).toMatchObject({
    value: { name: 'usage.query', input },
  });
});

test('message.send still cannot name a different sender', () => {
  const plan = planSessionDoorCall({
    sender: 'worker:a',
    name: 'message.send',
    input: { to: 'neo:root', text: 'hi', from: 'worker:b' },
  });
  expect(plan).toMatchObject({ value: { input: { to: 'neo:root', text: 'hi' } } });
  expect((plan as { value: { input: object } }).value.input).not.toHaveProperty('from');
});

test('a Codex worker reaches its own self-wake operations through the door', () => {
  for (const name of ['schedule.self.create', 'schedule.self.list', 'schedule.self.delete'])
    expect(
      planSessionDoorCall({ sender: 'codex-desktop:thread-1', name, input: {} })
    ).toMatchObject({ value: { name, caller: { sessionId: 'codex-desktop:thread-1' } } });
  expect(
    planSessionDoorCall({ sender: 'codex-desktop:thread-1', name: 'schedule.session.create' })
  ).toMatchObject({ reason: expect.stringMatching(/^not_allowed/) });
});
