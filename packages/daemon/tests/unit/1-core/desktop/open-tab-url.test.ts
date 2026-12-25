import { expect, test } from 'vitest';
import { DesktopCallInput } from '../../../../src/lib/desktop/call-input.ts';

const accepts = (url: string) =>
  DesktopCallInput.safeParse({ tool: 'open_tab', args: { url } }).success;

test('open_tab takes web addresses in any letter case and nothing else', () => {
  expect(accepts('https://example.com/?q=parking')).toBe(true);
  expect(accepts('HTTP://localhost:80/')).toBe(true);
  expect(accepts('file:///etc/hosts')).toBe(false);
  expect(accepts('javascript://example.com/')).toBe(false);
  expect(accepts('https://example.com/a b')).toBe(false);
});
