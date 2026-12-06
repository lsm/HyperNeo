import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const root = new URL('../../../', import.meta.url);
const daemonRequire = createRequire(new URL('packages/daemon/package.json', root));
const stdioPath = daemonRequire.resolve('@modelcontextprotocol/sdk/client/stdio.js');
const { version } = createRequire(stdioPath)('cross-spawn/package.json');
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const lockfile = Bun.JSONC.parse(readFileSync(new URL('bun.lock', root), 'utf8'));
const lockedVersions = Object.values(lockfile.packages)
  .map(([locator]) => locator)
  .filter((locator) => locator.startsWith('cross-spawn@'))
  .map((locator) => locator.slice('cross-spawn@'.length));
const affectedRange = '<6.0.8 || >=7.0.0 <7.1.1';
const vulnerableVersions = lockedVersions.filter((lockedVersion) =>
  Bun.semver.satisfies(lockedVersion, affectedRange)
);
console.log(
  `MCP SDK resolves cross-spawn ${version}. Vulnerable lockfile entries: ${vulnerableVersions.length}.`
);
assert.deepEqual(vulnerableVersions, [], 'Lockfile contains versions affected by GHSA-w3gc-668g-rf8f');
assert.ok(lockedVersions.includes(version), `Lockfile does not list cross-spawn ${version}`);
assert.equal(version, manifest.overrides['cross-spawn']);

const { Client } = daemonRequire('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = daemonRequire(stdioPath);
const serverPath = daemonRequire.resolve('@modelcontextprotocol/sdk/server/index.js');
const transportPath = daemonRequire.resolve('@modelcontextprotocol/sdk/server/stdio.js');
const client = new Client({ name: 'stdio-proof-client', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [
    '--eval',
    `const { Server } = require(${JSON.stringify(serverPath)});
     const { StdioServerTransport } = require(${JSON.stringify(transportPath)});
     const server = new Server({ name: 'stdio-proof-server', version: '1.0.0' });
     await server.connect(new StdioServerTransport());`,
  ],
});

try {
  await client.connect(transport);
  assert.equal(client.getServerVersion()?.name, 'stdio-proof-server');
  assert.deepEqual(await client.ping({ timeout: 5_000 }), {});
  console.log('MCP stdio server initialized and answered ping. Replies: 1.');
} finally {
  await transport.close();
}
