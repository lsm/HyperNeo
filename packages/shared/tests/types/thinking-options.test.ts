import { describe, expect, test } from 'bun:test';
import { THINKING_OPTIONS } from '../../src/types.ts';

describe('THINKING_OPTIONS', () => {
  test('lists every level for every model, from Off to Ultra', () => {
    expect(THINKING_OPTIONS).toEqual([
      { value: 'off', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Extra High' },
      { value: 'max', label: 'Max' },
      { value: 'ultra', label: 'Ultra' },
    ]);
  });
});
