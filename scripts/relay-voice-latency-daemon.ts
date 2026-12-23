#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

const [dir, port = '0'] = process.argv.slice(2);
if (!dir) {
  process.stderr.write(
    'Usage: bun scripts/relay-voice-latency-daemon.ts <run-dir> [port]\nStart it with env -i; see the journey.\n'
  );
  process.exit(2);
}
const run = resolve(dir);
assert.equal(process.env.NODE_ENV, 'test', 'NODE_ENV must be test');
assert.equal(process.env.HOME, join(run, 'home'), 'HOME must be <run-dir>/home');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'), 'data dir must be <run-dir>/data');
assert(!['8399', '8499'].includes(port), 'that port belongs to a real daemon');
for (const name of ['home', 'data', 'workspace']) mkdirSync(join(run, name), { recursive: true });

const RATE = 24_000;
const reply = Buffer.alloc(60 * RATE * 2);
for (let i = 0; i < reply.length / 2; i++)
  reply.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * 440) / RATE) * 16000), i * 2);
const tts = createServer((request, response) => {
  if (request.url !== '/v1/audio/speech') return void response.writeHead(404).end();
  request.resume();
  response.writeHead(200, { 'Content-Type': 'audio/pcm' }).end(reply);
});
tts.listen(0, '127.0.0.1');
await once(tts, 'listening');
process.env.HYPERNEO_SPEECH_URL = `http://127.0.0.1:${(tts.address() as AddressInfo).port}`;

const asr = spawn(
  process.execPath,
  [resolve(import.meta.dir, '../.claude/skills/verify/asr-stub.ts'), '0'],
  { stdio: ['ignore', 'pipe', 'inherit'] }
);
const [ready] = await once(createInterface({ input: asr.stdout }), 'line');
const asrPort = /127\.0\.0\.1:(\d+)/.exec(String(ready))?.[1];
assert(asrPort, 'the ASR stub did not report a port');

const { createDaemonApp } = await import('../packages/daemon/src/app.ts');
const { getConfig } = await import('../packages/daemon/src/config.ts');
const { createLocalSocket } = await import(
  '../packages/daemon/src/lib/pairing/local-credential.ts'
);
const { MessageHub, WebSocketClientTransport } = await import('../packages/shared/src/mod.ts');

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: Number(port), host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
await app.jobProcessor.stop();

const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
});
hub.registerTransport(transport);
await transport.initialize();
await hub.request('settings.global.update', {
  updates: {
    voice: {
      enabled: true,
      endpoint: `http://127.0.0.1:${asrPort}/v1/audio/transcriptions`,
      streamEndpoint: `ws://127.0.0.1:${asrPort}/v1/listen`,
      model: 'stub',
      mode: 'streaming',
      streamProtocol: 'deepgram',
      allowPrivateNetwork: true,
    },
  },
});

const transcriptId = crypto.randomUUID();
const now = new Date().toISOString();
await app.db.createSession({
  id: transcriptId,
  title: 'Latency large transcript',
  workspacePath: join(run, 'workspace'),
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
} as never);
for (let i = 0; i < 20; i++)
  await app.db.saveSDKMessage(transcriptId, {
    type: 'user',
    uuid: crypto.randomUUID(),
    session_id: transcriptId,
    parent_tool_use_id: null,
    message: { role: 'user', content: `${i} ${'synthetic transcript line. '.repeat(4000)}` },
  } as SDKMessage);

const userMessages = app.db.getDatabase().prepare(
  `SELECT m.rowid AS row, m.session_id AS sessionId FROM sdk_messages m
     JOIN sessions s ON s.id = m.session_id
     WHERE m.rowid > ? AND m.message_type = 'user' AND s.id LIKE 'neo:%' ORDER BY m.rowid`
);
const { createOperationMcpHandler } = await import(
  '../packages/daemon/src/lib/operations/mcp-adapter.ts'
);
let seen = 0;
let replying = false;
const watch = setInterval(async () => {
  if (replying) return;
  replying = true;
  for (const { row, sessionId } of userMessages.all(seen) as {
    row: number;
    sessionId: string;
  }[]) {
    seen = row;
    const say = createOperationMcpHandler(
      () => app.sessionManager.getOperationRegistry(),
      () => ({ sessionId, role: 'neo' })
    );
    const spoken = await say({
      name: 'neo.speech.say',
      input: { requestId: `latency-${row}`, text: 'Sixty seconds of synthetic speech.' },
    });
    process.stdout.write(`reply for message ${row}: ${spoken.content[0].text}\n`);
  }
  replying = false;
}, 20);

process.stdout.write(
  `ready: http://127.0.0.1:${app.server.port}\ntranscript session: ${transcriptId}\n`
);
await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
clearInterval(watch);
await transport.close();
hub.cleanup();
asr.kill();
tts.close();
await app.cleanup();
process.exit(0);
