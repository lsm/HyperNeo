import { describe, expect, test } from 'bun:test';
import { autoModeRefusal } from '../../../../src/lib/drivers/claude-runtime-identity.ts';

describe('autoModeRefusal', () => {
  test.each([
    'claude-opus-4-5',
    'claude-opus-4-5-20251101',
    'claude-sonnet-4-5',
    'claude-sonnet-4-20241022',
    'claude-opus-4-1',
    'claude-haiku-4-5',
    'claude-3-5-sonnet-20241022',
    'claude-haiku-4-5-20251001',
    'claude-3-5-haiku-20241022',
    'claude-3-opus-20240229',
  ])('refuses %s in auto mode', (model) => {
    expect(autoModeRefusal(model, 'auto')).toContain(`${model} has no auto mode`);
  });

  test.each([
    'claude-opus-4-6',
    'claude-opus-5-6',
    'claude-sonnet-4-6',
    'claude-sonnet-5-6',
    'claude-haiku-5-5',
    'claude-fable-5-2',
    'opus',
    undefined,
  ])('starts %s in auto mode', (model) => {
    expect(autoModeRefusal(model, 'auto')).toBeNull();
  });

  test('leaves other permission modes to the caller', () => {
    expect(autoModeRefusal('claude-opus-4-5', 'bypassPermissions')).toBeNull();
    expect(autoModeRefusal('claude-opus-4-5', undefined)).toBeNull();
  });
});
