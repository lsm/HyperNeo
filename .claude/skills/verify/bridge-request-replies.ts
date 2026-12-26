import { strict as assert } from 'node:assert';
import type { CopilotClient } from '@github/copilot-sdk';
import { startEmbeddedServer } from '../../../packages/daemon/src/lib/providers/anthropic-copilot/server.ts';
import { createOllamaAnthropicBridgeServer } from '../../../packages/daemon/src/lib/providers/ollama-bridge-server.ts';
import { createOpenAIChatBridgeServer } from '../../../packages/daemon/src/lib/providers/openai-chat-bridge/server.ts';
import { createOpenAIResponsesBridgeServer } from '../../../packages/daemon/src/lib/providers/openai-responses-bridge/server.ts';

assert.equal(process.env.NODE_ENV, 'test');
const lines: string[] = [];
const stable = (text: string) =>
  text
    .replace(/^<!doctype html>[\s\S]*$/, 'HTML-ERROR-PAGE')
    .replace(/(msg_ollama_|toolu_ollama_|msg_copilot_|msg_)[a-z0-9-]+/g, '$1ID')
    .replace(/127\.0\.0\.1:\d+/g, 'HOST')
    .replace(/"updatedAt":\d+/g, '"updatedAt":0');

async function post(name: string, url: string, body: string) {
  const reply = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  lines.push(`${name} ${reply.status} ${stable(await reply.text())}`);
}

const user = { role: 'user', content: 'hi' };
const valid = { model: 'm', max_tokens: 10, messages: [user] };
const badImage = {
  role: 'user',
  content: [
    {
      type: 'image',
      source: { type: 'base64', media_type: 'text/plain', data: 'QQ' },
    },
  ],
};
const badRequests: Array<[string, string]> = [
  ['not-json', '{'],
  ['null', 'null'],
  ['empty-object', '{}'],
  ['bad-image', JSON.stringify({ ...valid, messages: [badImage] })],
  [
    'orphan-tool-result-image',
    JSON.stringify({
      ...valid,
      messages: [
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'x', content: 'y' }],
        },
        badImage,
      ],
    }),
  ],
];

async function probe(name: string, base: string) {
  for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
    for (const [label, body] of badRequests)
      await post(`${name} ${path} ${label}`, `${base}${path}`, body);
    await post(`${name} ${path} valid`, `${base}${path}`, JSON.stringify(valid));
  }
}

const ollamaStream = [
  JSON.stringify({ message: { content: 'he' } }),
  'not json',
  JSON.stringify({
    message: { tool_calls: [{ function: { name: 'Read', arguments: {} } }] },
  }),
  JSON.stringify({ message: { content: 'llo' } }),
];
for (const [label, tail] of [
  ['tail-done', JSON.stringify({ done: true, done_reason: 'length', eval_count: 3 })],
  ['tail-text-and-tool', JSON.stringify({ message: { content: '!', tool_calls: [{}] } })],
  ['tail-error', JSON.stringify({ error: 'boom' })],
  ['no-tail', ''],
]) {
  const server = await createOllamaAnthropicBridgeServer({
    baseUrl: 'http://upstream.invalid',
    fetchImpl: (async () =>
      new Response([...ollamaStream, tail].join('\n'))) as unknown as typeof fetch,
  });
  const base = `http://127.0.0.1:${server.port}`;
  if (label === 'tail-done') await probe('ollama', base);
  await post(`ollama stream ${label}`, `${base}/v1/messages`, JSON.stringify(valid));
  server.stop();
}

const upstreamDown = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
const chat = await createOpenAIChatBridgeServer({
  baseUrl: 'http://upstream.invalid/v1',
  fetchImpl: upstreamDown,
});
await probe('openai-chat', `http://127.0.0.1:${chat.port}`);
chat.stop();
const responses = await createOpenAIResponsesBridgeServer({
  openAIBaseUrl: 'http://upstream.invalid/v1',
  auth: { type: 'api_key' },
  models: [],
  fetchImpl: upstreamDown,
});
await probe('openai-responses', `http://127.0.0.1:${responses.port}`);
responses.stop();

const client = (fail: 'none' | 'create' | 'send') =>
  ({
    async listModels() {
      return [{ id: 'm', name: 'm', capabilities: { supports: {}, limits: {} } }];
    },
    async createSession(config: Record<string, unknown>) {
      lines.push(
        `copilot session ${JSON.stringify(config, (_key, value) => {
          if (typeof value === 'function') return 'fn';
          if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
          return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
        })}`
      );
      const hooks = config.hooks as Record<string, (input: unknown) => unknown>;
      const answer = config.onUserInputRequest as () => Promise<unknown>;
      lines.push(`copilot answer ${JSON.stringify(await answer())}`);
      for (const [error, recoverable, errorContext] of [
        ['overloaded', true, 'model_call'],
        ['402 no quota', true, 'model_call'],
        ['overloaded', false, 'tool_execution'],
      ])
        lines.push(
          `copilot hook ${JSON.stringify(hooks.onErrorOccurred({ error, recoverable, errorContext }) ?? null)}`
        );
      if (fail === 'create') throw new Error('create refused');
      const subs: Array<(e: { type: string; data: unknown }) => void> = [];
      const emit = (type: string, data: unknown = {}) => subs.forEach((h) => h({ type, data }));
      return {
        on: (h: (e: { type: string; data: unknown }) => void) => (subs.push(h), () => {}),
        async send() {
          if (fail === 'send') throw new Error('send refused');
          queueMicrotask(() => {
            emit('assistant.message_delta', { deltaContent: 'ok' });
            emit('assistant.message', { content: 'ok' });
            emit('session.idle');
          });
          return 'ok';
        },
        async abort() {},
        async disconnect() {},
      };
    },
  }) as unknown as CopilotClient;

const tools = [{ name: 'Read', description: 'read', input_schema: { type: 'object' } }];
for (const fail of ['none', 'create', 'send'] as const) {
  const server = await startEmbeddedServer(client(fail), '/tmp');
  if (fail === 'none') {
    await probe('copilot', server.url);
    await post('copilot too-large', `${server.url}/v1/messages`, 'x'.repeat(11 * 1024 * 1024));
  }
  for (const [label, extra] of [
    ['plain', { system: 'sys' }],
    ['tools', { tools }],
  ] as const)
    await post(
      `copilot ${fail} ${label}`,
      `${server.url}/v1/messages`,
      JSON.stringify({ ...valid, stream: false, ...extra })
    );
  await server.stop();
}

console.log(lines.join('\n'));
process.exit(0);
