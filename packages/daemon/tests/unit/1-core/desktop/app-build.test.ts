import { afterEach, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { readDesktopAppHealth } from '../../../../src/lib/desktop/app-build.ts';

const DAEMON = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);
let server: Server | null = null;
let root = '';
afterEach(() => {
  server?.close();
  server = null;
  if (root) rmSync(root, { recursive: true, force: true });
});

async function app(reply: unknown) {
  root = mkdtempSync('/tmp/app-build-');
  mkdirSync(join(root, 'desktop'));
  const requests: unknown[] = [];
  server = createServer((socket) =>
    socket.once('data', (chunk) => {
      requests.push(JSON.parse(chunk.toString()));
      socket.end(JSON.stringify(reply) + '\n');
    })
  );
  await new Promise<void>((resolve) => server!.listen(join(root, 'desktop/control.sock'), resolve));
  return requests;
}

test('readDesktopAppHealth reports the running app build and whether it matches the daemon', async () => {
  const requests = await app({ ok: true, result: { version: '0.67.0', commit: OLDER } });
  expect(await readDesktopAppHealth(root, DAEMON)).toEqual({
    version: '0.67.0',
    commit: OLDER,
    matchesDaemon: false,
  });
  expect(requests).toEqual([{ action: 'build' }]);
  expect(await readDesktopAppHealth(root, OLDER)).toMatchObject({ matchesDaemon: true });
});

test('readDesktopAppHealth reports an app too old to answer as an unknown build', async () => {
  await app({ ok: false, error: 'Invalid worker identifier' });
  expect(await readDesktopAppHealth(root, DAEMON)).toEqual({
    version: null,
    commit: null,
    matchesDaemon: false,
  });
});

test('readDesktopAppHealth reports no app when none is listening', async () => {
  root = mkdtempSync('/tmp/app-build-');
  expect(await readDesktopAppHealth(root, DAEMON)).toBeNull();
});
