import { afterEach, describe, expect, it } from 'bun:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAnthropicMessagesBridgeServer } from '../../../../src/lib/providers/anthropic-messages-bridge/server';
import { createOpenAIChatBridgeServer } from '../../../../src/lib/providers/openai-chat-bridge/server';

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
const CRASH = 'engine stopped unexpectedly, exit code 1';

type Answer = { status: number; body: string; contentType?: string };
type ErrorBody = { error: { type: string; message: string } };

describe.skipIf(!isBun)('a model server failure behind a bridge', () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  async function fakeModelServer(answer: Answer): Promise<string> {
    const server: Server = createServer((req, res) => {
      req.resume();
      res.writeHead(answer.status, { 'content-type': answer.contentType ?? 'application/json' });
      res.end(answer.body);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    stops.push(() => server.close());
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function ask(kind: 'chat' | 'messages', answer: Answer, stream = true): Promise<Response> {
    const baseUrl = await fakeModelServer(answer);
    const bridge =
      kind === 'chat'
        ? await createOpenAIChatBridgeServer({ baseUrl: `${baseUrl}/v1`, apiKey: 'fake' })
        : await createAnthropicMessagesBridgeServer({ baseUrl, apiKey: 'fake' });
    stops.push(() => bridge.stop());
    return await fetch(`http://127.0.0.1:${bridge.port}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'local-model',
        max_tokens: 16,
        stream,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
  }

  const typed = (message: string, type = 'server_error') =>
    JSON.stringify({ error: { type, message } });

  for (const kind of ['chat', 'messages'] as const) {
    it(`${kind}: a crashed engine keeps its 500 and says the model server failed`, async () => {
      const response = await ask(kind, { status: 500, body: typed(CRASH) });
      expect(response.status).toBe(500);
      expect(response.headers.get('x-should-retry')).toBe('true');
      expect(((await response.json()) as ErrorBody).error).toEqual({
        type: 'api_error',
        message: `The model server failed: ${CRASH}`,
      });
    });

    it(`${kind}: an overload answer stays overloaded`, async () => {
      const response = await ask(kind, {
        status: 503,
        body: typed('The engine is currently overloaded, please try again later'),
      });
      expect(response.status).toBe(529);
      expect(((await response.json()) as ErrorBody).error.type).toBe('overloaded_error');
    });

    it(`${kind}: a failure message loses keys and addresses and is shortened`, async () => {
      const response = await ask(kind, {
        status: 502,
        body: typed(
          `proxy http://10.0.0.7:8080/v1?key=abc to model.lan:9000 and 192.168.1.4:1234 failed with Bearer abcdefghijklmnop api_key=hunter2 sk-abcdefghijklmnopqrst ${'x'.repeat(900)}`
        ),
      });
      expect(response.status).toBe(502);
      const { message } = ((await response.json()) as ErrorBody).error;
      expect(message).toStartWith('The model server failed: proxy ');
      expect(message).not.toMatch(
        /10\.0\.0\.7|model\.lan|192\.168|abcdefghijklmnop|hunter2|key=abc/
      );
      expect(message.length).toBeLessThan(350);
    });

    it(`${kind}: an HTML error page is named by its status`, async () => {
      const response = await ask(kind, {
        status: 502,
        contentType: 'text/html',
        body: '<html><body>Bad Gateway at 10.0.0.7</body></html>',
      });
      expect(response.status).toBe(502);
      expect(((await response.json()) as ErrorBody).error.message).toBe(
        'The model server failed: HTTP 502'
      );
    });
  }

  it('chat: an engine that crashes mid-stream fails as a retryable server error', async () => {
    const crashed = {
      status: 200,
      contentType: 'text/event-stream',
      body: `data: ${typed(CRASH)}\n\n`,
    };
    const streamed = await (await ask('chat', crashed)).text();
    expect(streamed).toContain('"type":"api_error"');
    expect(streamed).toContain(`The model server failed: ${CRASH}`);
    expect(streamed).not.toContain('overloaded');
    const fallback = await ask('chat', crashed, false);
    expect(fallback.status).toBe(500);
  });
});
