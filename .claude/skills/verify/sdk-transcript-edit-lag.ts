import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import {
  repairSDKSessionFile,
  sanitizeAssistantUsageInSDKSessionFile,
} from '../../../packages/daemon/src/lib/sdk-session-file-manager.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { observeSlowFile } from './slow-file.ts';

const [edit, method, run] = process.argv.slice(2);
assert(edit === 'remove' || edit === 'sanitize' || edit === 'repair');
assert(
  method === 'access' || method === 'realpath' || method === 'readFile' || method === 'writeFile'
);
const readFixture = readFileSync;
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);

const workspace = join(run, 'workspace');
const alias = join(run, 'alias');
mkdirSync(workspace);
symlinkSync(workspace, alias);
const sdkId = crypto.randomUUID();
const fixtureDir = join(run, 'sdk');
process.env.TEST_SDK_SESSION_DIR = fixtureDir;
const transcript = join(
  fixtureDir,
  'projects',
  realpathSync(workspace).replace(/[/.]/g, '-'),
  `${sdkId}.jsonl`
);
mkdirSync(dirname(transcript), { recursive: true });
const caller = {
  type: 'assistant',
  uuid: 'caller',
  message: {
    role: 'assistant',
    usage: { input_tokens: null, output_tokens: 5 },
    content: [{ type: 'tool_use', id: 'tool', name: 'fixture', input: {} }],
  },
};
const output = {
  parentUuid: 'caller',
  type: 'user',
  uuid: 'output',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'output-fixture' }],
  },
};
const history =
  edit === 'repair'
    ? [{ type: 'assistant', uuid: 'earlier', message: { content: [] } }, output]
    : [caller, output];
writeFileSync(transcript, history.map((line) => JSON.stringify(line)).join('\n') + '\n', {
  mode: 0o600,
});

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(data, 'local-rpc.credential')),
});
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const sessionId = crypto.randomUUID();
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    sdkSessionId: sdkId,
    title: 'Synthetic transcript session',
    workspacePath: alias,
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  if (edit === 'repair') {
    const message = { ...caller, session_id: sdkId };
    assert(
      await app.db.saveSDKMessage(sessionId, message as Parameters<typeof app.db.saveSDKMessage>[1])
    );
  }

  await observeSlowFile(run, method === 'realpath' ? alias : transcript, method, async () => {
    if (edit === 'remove') {
      const reply = await hub.request('message.removeOutput', { sessionId, messageUuid: output.uuid });
      assert.deepEqual(reply, { success: true });
      assert.deepEqual(app.db.getSession(sessionId)?.metadata.removedOutputs, [output.uuid]);
      const saved = readFixture(transcript, 'utf8');
      assert(saved.includes('Output removed by user'));
      assert(!saved.includes('output-fixture'));
      assert.deepEqual(JSON.parse(saved.split('\n')[0]), caller);
    } else if (edit === 'sanitize') {
      const reply = await sanitizeAssistantUsageInSDKSessionFile(alias, sdkId);
      assert.equal(reply.success, true);
      assert.equal(reply.sanitizedCount, 1);
      const saved = readFixture(transcript, 'utf8');
      assert.deepEqual(JSON.parse(saved.split('\n')[0]).message.usage, {
        input_tokens: 0,
        output_tokens: 5,
      });
    } else {
      const reply = await repairSDKSessionFile(alias, sdkId, sessionId, app.db);
      assert.equal(reply.success, true, JSON.stringify(reply));
      assert.equal(reply.repairedCount, 1);
      assert(reply.backupPath);
      assert(!readFixture(reply.backupPath, 'utf8').includes('"type":"tool_use"'));
      assert(readFixture(transcript, 'utf8').includes('"type":"tool_use"'));
    }
  });
  assert.equal((await hub.request<{ status: string }>('system.health', {})).status, 'ok');
  console.log(`PASS: ${edit} with delayed ${method}`);
} finally {
  await transport.close();
  await app.cleanup();
}
