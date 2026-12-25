import { fixtureEndpoint } from '../desktop/fixture-endpoint.ts';
import { afterEach, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import {
  readDesktopAppBuild,
  readDesktopAppHealth,
} from '../../../../src/lib/desktop/app-build.ts';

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
  await new Promise<void>((resolve) => server!.listen(fixtureEndpoint(root), resolve));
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

test('readDesktopAppBuild reads the features the app lists', async () => {
  await app({
    ok: true,
    result: { version: '0.78.0', commit: DAEMON, features: ['targetVisible'] },
  });
  expect(await readDesktopAppBuild(root)).toEqual({
    version: '0.78.0',
    commit: DAEMON,
    features: ['targetVisible'],
  });
});

test('readDesktopAppBuild reads the tools the bundled driver adds', async () => {
  const driverTools = [
    { name: 'listed_input', description: 'Adds.', inputSchema: { type: 'object', properties: {} } },
  ];
  await app({ ok: true, result: { version: '0.79.0', commit: DAEMON, driverTools } });
  expect((await readDesktopAppBuild(root))?.driverTools).toEqual(driverTools);
});

test('readDesktopAppBuild drops driver tools it cannot offer and keeps the rest of the build', async () => {
  const tool = (name: string, inputSchema: unknown = { type: 'object', properties: {} }) => ({
    name,
    description: 'Adds.',
    inputSchema,
  });
  const driverTools = [
    tool('listed_input'),
    tool('listed_input'),
    tool('click'),
    tool('report'),
    tool('blue_pill'),
    tool('Bad Name'),
    tool('no_object', { type: 'string' }),
    tool('bad_schema', { type: 'object', properties: { a: { $ref: '#/missing' } } }),
    tool('no_fields', { type: 'object', allOf: [{ type: 'object', properties: {} }] }),
    null,
  ];
  const result = { version: '0.79.0', commit: DAEMON, features: ['endTodos'] };
  await app({ ok: true, result: { ...result, driverTools } });
  expect(await readDesktopAppBuild(root)).toEqual({ ...result, driverTools: [driverTools[0]] });
});

test('readDesktopAppBuild ignores a driver tool list that is not a list', async () => {
  const result = { version: '0.79.0', commit: DAEMON, features: ['endTodos'] };
  await app({ ok: true, result: { ...result, driverTools: {} } });
  expect(await readDesktopAppBuild(root)).toMatchObject(result);
});

test('readDesktopAppBuild reads no features from an app that lists none', async () => {
  await app({ ok: true, result: { version: '0.67.0', commit: OLDER } });
  expect((await readDesktopAppBuild(root))?.features).toEqual([]);
});

test('readDesktopAppBuild reads no features from an app too old to answer', async () => {
  await app({ ok: false, error: 'Invalid worker identifier' });
  expect((await readDesktopAppBuild(root))?.features).toEqual([]);
});
