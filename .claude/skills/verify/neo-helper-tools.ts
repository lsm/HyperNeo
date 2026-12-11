import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { query } from '../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { AnthropicProvider } from '../../../packages/daemon/src/lib/providers/anthropic-provider.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';

const run = resolve(process.argv.at(-1)!);
const cli = process.env.VERIFY_CLAUDE;
assert(cli?.startsWith('/'), 'Select the pinned native SDK executable with VERIFY_CLAUDE');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
process.env.CLAUDE_CONFIG_DIR = join(run, 'sdk');
process.env.TEST_SDK_SESSION_DIR = join(run, 'sdk');
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const model = createServer((_request, response) => response.writeHead(503).end());
await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
const endpoint = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
  },
  verbose: false,
});
const evidence: Record<string, unknown> = {};
try {
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  getProviderRegistry().register(new AnthropicProvider());
  const manager = app.sessionManager;
  const config = { provider: 'anthropic', model: 'sonnet' } as const;
  const root = await manager.createSession({ sessionId: `neo:${crypto.randomUUID()}`, title: 'Neo', config });
  app.db
    .getDatabase()
    .prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')")
    .run(root);
  const helper = await manager.createSession({
    sessionId: `neo:clone:${crypto.randomUUID()}`,
    title: 'Neo · helper',
    parentSessionId: root,
    config,
  });

  const started = async (id: string) => {
    const session = await manager.getSessionForControl(id);
    assert(session);
    const options = await session.optionsBuilder.build();
    const stream = query({
      prompt: 'Synthetic startup probe.',
      options: {
        ...options,
        pathToClaudeCodeExecutable: cli,
        resume: undefined,
        sessionId: undefined,
        sandbox: { enabled: false },
        env: { ...options.env, ANTHROPIC_BASE_URL: endpoint },
      },
    });
    const limit = setTimeout(() => stream.close(), 30_000);
    try {
      for await (const message of stream)
        if (message.type === 'system' && message.subtype === 'init')
          return {
            tools: message.tools.toSorted(),
            mcpServers: message.mcp_servers.map(({ name }) => name),
            skills: message.skills,
            plugins: message.plugins,
          };
    } finally {
      clearTimeout(limit);
      stream.close();
    }
    throw new Error(`${id} never reported its tools`);
  };
  const neoStart = await started(root);
  const helperStart = await started(helper);
  Object.assign(evidence, { neoStart, helperStart });
  for (const tool of ['Bash', 'Skill', 'WebFetch', 'WebSearch'])
    assert(neoStart.tools.includes(tool), `Neo keeps ${tool}`);
  assert.deepEqual(
    helperStart.tools.filter((name) => !name.startsWith('mcp__hyperneo-operations__')),
    ['Glob', 'Grep', 'Read']
  );
  assert(helperStart.tools.includes('mcp__hyperneo-operations__neo_todo'));
  assert.deepEqual(helperStart.mcpServers, ['hyperneo-operations']);
  assert.deepEqual(helperStart.plugins.filter(({ path }) => path !== 'builtin'), []);

  const door = async (id: string) => {
    const session = await manager.getSessionForControl(id);
    const server = (await session!.getOperationMcpServer())!;
    const client = new Client({ name: 'helper-proof', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(right);
    await client.connect(left);
    return async (name: string, input: object = {}) => {
      const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
      assert(Array.isArray(reply.content) && reply.content[0]?.type === 'text');
      return JSON.parse(reply.content[0].text) as Record<string, unknown>;
    };
  };
  const asNeo = await door(root);
  const asHelper = await door(helper);
  const refused = [
    'neo.todo.add',
    'neo.todo.edit',
    'neo.todo.remove',
    'neo.question.ask',
    'neo.matter.outcome',
    'neo.matter.settle',
    'neo.publication.publish',
    'work.send',
    'work.start',
    'message.send',
  ];
  const allowed = [
    'neo.todo.read',
    'neo.matter.read',
    'work.status',
    'work.read',
    'neo.todo.continue',
    'neo.todo.wait',
    'neo.todo.done',
    'neo.helper.report',
  ];
  const codes: Record<string, unknown> = {};
  for (const name of refused) {
    const reply = await asHelper(name);
    codes[name] = reply.code;
    assert.equal(reply.code, 'forbidden', name);
    assert.equal((await asHelper('operations.describe', { name })).found, false, name);
    assert.equal((await asNeo('operations.describe', { name })).found, true, name);
    assert.notEqual((await asNeo(name)).code, 'forbidden', name);
  }
  for (const name of allowed) {
    const reply = await asHelper(name);
    codes[name] = reply.code ?? 'ran';
    assert.notEqual(reply.code, 'forbidden', name);
    assert.equal((await asHelper('operations.describe', { name })).found, true, name);
  }
  evidence.codes = codes;
  console.log(
    `PASS helper tools=${helperStart.tools.length} refused=${refused.length} allowed=${allowed.length}`
  );
} finally {
  writeFileSync(join(run, 'evidence/neo-helper-tools.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
  model.closeAllConnections();
  await new Promise<void>((done) => model.close(() => done()));
}
