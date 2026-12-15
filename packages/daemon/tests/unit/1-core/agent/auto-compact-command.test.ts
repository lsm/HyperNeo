import { describe, expect, it } from 'bun:test';
import { parseAutoCompactCommand } from '../../../../src/lib/agent/auto-compact-command';

describe('parseAutoCompactCommand', () => {
  it.each([
    ['/autocompact 300k', 300_000],
    ['/auto-compact 0.5M', 500_000],
    ['  /autocompact 200  ', 200_000],
    ['/autocompact 200000', 200_000],
    ['/autocompact auto', undefined],
    ['/autocompact reset', undefined],
  ])('reads a window from %s', (text, window) => {
    expect(parseAutoCompactCommand(text)).toEqual({ kind: 'set', window });
  });

  it('reads the bare command under both spellings', () => {
    expect(parseAutoCompactCommand('/autocompact')).toEqual({ kind: 'show' });
    expect(parseAutoCompactCommand([{ type: 'text', text: '/auto-compact' }])).toEqual({
      kind: 'show',
    });
  });

  it.each(['/autocompact 5k', '/autocompact soon', '/compact', 'see /autocompact 300k'])(
    'leaves %s for the CLI',
    (text) => {
      expect(parseAutoCompactCommand(text)).toBeNull();
    }
  );
});
