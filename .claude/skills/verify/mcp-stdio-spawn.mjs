import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const root = new URL('../../../', import.meta.url);
const daemonRequire = createRequire(new URL('packages/daemon/package.json', root));
const stdioPath = daemonRequire.resolve('@modelcontextprotocol/sdk/client/stdio.js');
const { version } = createRequire(stdioPath)('cross-spawn/package.json');
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const lockfile = readFileSync(new URL('bun.lock', root), 'utf8');
const vulnerableEntries = [...lockfile.matchAll(/"cross-spawn@7\.1\.0"/g)].length;
console.log(`MCP SDK resolves cross-spawn ${version}. Vulnerable lockfile entries: ${vulnerableEntries}.`);
assert.equal(vulnerableEntries, 0);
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
