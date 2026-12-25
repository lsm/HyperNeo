import { expect, test } from 'bun:test';
import { raiseMainThreadPriority } from '../../../../src/lib/main-thread-priority';

test('raiseMainThreadPriority reports false where the native call is unavailable', async () => {
  const supported = process.platform === 'darwin' && 'Bun' in globalThis;
  expect(await raiseMainThreadPriority()).toBe(supported);
});
