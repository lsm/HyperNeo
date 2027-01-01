import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [, , binary, webDist, directory] = process.argv;
assert(binary && webDist && directory, 'Expected the compiled CLI, web dist, and isolated run');
const run = resolve(directory);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const reserved = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
const port = reserved.port;
await reserved.stop(true);
assert.notEqual(port, 8399);

const daemon = Bun.spawn([
  resolve(binary), '--host', '127.0.0.1', '--port', String(port),
  '--db-path', join(run, 'data', 'daemon.db'), '--workspace', run,
], {
  cwd: run, env: process.env, stdout: 'ignore', stderr: 'inherit',
});
const origin = `http://127.0.0.1:${port}`;
try {
  let html = '';
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && daemon.exitCode === null) {
    const response = await fetch(origin).catch(() => null);
    if (response?.ok) {
      html = await response.text();
      break;
    }
    await Bun.sleep(50);
  }
  assert(html, 'The compiled CLI did not serve its web entry');
  const paths = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)]
    .map((match) => match[1]))];
  assert(paths.some((path) => path.endsWith('.css')));
  assert(paths.some((path) => path.endsWith('.js')));

  const assets = await Promise.all(paths.map(async (path) => {
    const url = origin + path;
    const expected = readFileSync(join(resolve(webDist), path));
    const [get, head] = await Promise.all([fetch(url), fetch(url, { method: 'HEAD' })]);
    assert.equal(get.status, 200, path);
    assert.equal(head.status, 200, path);
    assert.equal((await head.arrayBuffer()).byteLength, 0, path);
    assert.match(get.headers.get('cache-control') ?? '', /immutable/, path);
    assert.equal(head.headers.get('cache-control'), get.headers.get('cache-control'), path);
    const type = get.headers.get('content-type');
    if (path.endsWith('.css')) assert.match(type ?? '', /text\/css/, path);
    if (path.endsWith('.js')) assert.match(type ?? '', /javascript/, path);
    assert.equal(head.headers.get('content-type'), type, path);
    const actual = Buffer.from(await get.arrayBuffer());
    assert.equal(Buffer.compare(actual, expected), 0, path);
    return { path, bytes: actual.length, type };
  }));
  const evidence = { assets, requests: 2 * assets.length + 1 };
  writeFileSync(join(run, 'evidence', 'compiled-web-assets.json'), JSON.stringify(evidence));
  console.log(JSON.stringify({ assets: assets.length, requests: evidence.requests }));
} finally {
  daemon.kill('SIGTERM');
  const timeout = setTimeout(() => daemon.kill('SIGKILL'), 15_000);
  const code = await daemon.exited;
  clearTimeout(timeout);
  console.log(JSON.stringify({ daemonExit: code }));
  assert.equal(code, 0);
}
