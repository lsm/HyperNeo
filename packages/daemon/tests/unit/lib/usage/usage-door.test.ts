import { expect, test } from 'bun:test';
import { planSessionDoorCall } from '../../../../src/lib/messaging/session-door.ts';

test('the hyperneo usage command reaches usage.query through the session door', () => {
  expect(
    planSessionDoorCall({ sender: 'cli', name: 'usage.query', input: { bucket: 'day' } })
  ).toMatchObject({ value: { name: 'usage.query', input: { bucket: 'day' } } });
});
