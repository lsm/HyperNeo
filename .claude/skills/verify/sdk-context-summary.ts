import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { initializeProviders } from '../../../packages/daemon/src/lib/providers/factory.ts';
import {
  type ContextInfo,
  MessageHub,
  WebSocketClientTransport,
} from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, undefined);
assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
for (const dir of ['workspace', 'evidence', 'home/.claude']) {
  mkdirSync(join(run, dir), { recursive: true });
}
for (const name of ['gh', 'security', 'open']) {
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
}
writeFileSync(
  join(run, 'home/.claude/settings.json'),
  JSON.stringify({ apiKeyHelper: 'printf synthetic-loopback-only' })
);

const model = 'claude-haiku-4-5-20251001';
const usage = { input_tokens: 12_345, output_tokens: 35 };
const countDelayMs = 3000;
const reply = 'Synthetic context reply.';
let modelRequests = 0;
let tokenCountRequests = 0;
const mock = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/v1/messages/count_tokens') {
      tokenCountRequests++;
      await delay(countDelayMs, undefined, { signal: request.signal });
      return Response.json({ input_tokens: 250 });
    }
    if (pathname !== '/v1/messages') return new Response(null, { status: 404 });
    modelRequests++;
    const content = { type: 'text', text: reply };
    const message = {
      id: `msg_${crypto.randomUUID()}`,
      type: 'message',
      model,
      role: 'assistant',
      content: [content],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage,
    };
    const body = (await request.json()) as { stream?: boolean };
    if (!body.stream) return Response.json(message);
    const events = [
      ['message_start', { message: { ...message, content: [], stop_reason: null } }],
      ['content_block_start', { index: 0, content_block: { ...content, text: '' } }],
      ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } }],
      ['content_block_stop', { index: 0 }],
      ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }],
      ['message_stop', {}],
    ];
    return new Response(
      events
        .map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ ...data, type })}\n\n`)
        .join(''),
      { headers: { 'content-type': 'text/event-stream' } }
    );
  },
});
assert.notEqual(mock.port, 8399);

const workspacePath = join(run, 'workspace');
const updated = Promise.withResolvers<ContextInfo>();
const timeoutLogged = Promise.withResolvers<null>();
let timeouts = 0;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
let observed: ContextInfo | null | undefined;
let deadline: ReturnType<typeof setTimeout> | undefined;
const unsubscribe = subscribeToStructuredLogs(({ message }) => {
  if (message.includes('query.getContextUsage() timed out')) {
    timeouts++;
    timeoutLogged.resolve(null);
  }
});
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({
        host: '127.0.0.1',
        port: 0,
        dbPath: join(run, 'data/daemon.db'),
        workspaceRoot: workspacePath,
      }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  assert.notEqual(app.server.port, 8399);
  const registry = initializeProviders();
  registry.unregister('anthropic');
  registry.register({
    id: 'anthropic',
    displayName: 'Synthetic loopback',
    capabilities: { nativeWebTools: true },
    isAvailable: () => true,
    ownsModel: () => true,
    buildSdkConfig: () => ({
      envVars: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    }),
  } as Parameters<typeof registry.register>[0]);
  await app.settingsManager.updateGlobalSettings({ settingSources: ['user'] });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: createLocalSocket,
  });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath,
    title: 'Synthetic context refresh',
    config: {
      provider: 'anthropic',
      model,
      thinkingLevel: 'off',
      queryMode: 'immediate',
      includePartialMessages: false,
    },
  });
  await hub.joinChannel(`session:${sessionId}`);
  hub.onEvent<ContextInfo>('context.updated', (info, event) => {
    if (
      event?.channel === `session:${sessionId}` &&
      info.apiUsage?.inputTokens === usage.input_tokens
    ) {
      updated.resolve(info);
    }
  });
  assert(await hub.request('message.send', { sessionId, content: 'Reply with a short sentence.' }));
  observed = await Promise.race([
    updated.promise,
    timeoutLogged.promise,
    new Promise<never>((_, reject) => {
      deadline = setTimeout(
        () => reject(new Error('No context update or SDK timeout received')),
        25_000
      );
    }),
  ]);
  assert(observed, 'The chat did not receive the context snapshot before the SDK request timed out');
  assert(modelRequests > 0, 'The SDK must complete a model request');
  assert.equal(tokenCountRequests, 0);
  assert.equal(timeouts, 0);
  assert(observed.totalUsed >= usage.input_tokens);
  assert(observed.totalCapacity > observed.totalUsed);
  assert(
    observed.sdkAutoCompactThreshold && observed.sdkAutoCompactThreshold < observed.totalCapacity
  );
  assert(Object.keys(observed.breakdown).length > 0);
} finally {
  clearTimeout(deadline);
  unsubscribe();
  try {
    await transport?.close();
    await app?.cleanup();
  } finally {
    await mock.stop(true);
    const evidence = {
      countDelayMs,
      modelRequests,
      tokenCountRequests,
      timeouts,
      context: observed ?? null,
    };
    writeFileSync(join(run, 'evidence/sdk-context-summary.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify(evidence));
  }
}
