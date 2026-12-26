import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  configureLogger,
  getLoggerConfig,
  LogLevel,
  subscribeToStructuredLogs,
} from '@hyperneo/shared';
import {
  createOpenAIResponsesBridgeServer,
  type OpenAIResponsesBridgeServer,
} from '../../../../../src/lib/providers/openai-responses-bridge/server';

type Upstream = () => Response;

const stream =
  (...events: object[]): Upstream =>
  () =>
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    });
const completed = (id: string, output: object[] = []) => ({
  type: 'response.completed',
  response: { id, usage: { input_tokens: 1, output_tokens: 1 }, output },
});
const answer = stream(
  { type: 'response.output_text.delta', delta: 'done' },
  completed('resp_done')
);
const toolCall = stream(
  { type: 'response.function_call_arguments.done', call_id: 'c1', name: 'f', arguments: '{}' },
  completed('resp_tool')
);
const reasoned = stream(
  { type: 'response.output_text.delta', delta: 'ok' },
  {
    ...completed('resp_reason', [{ type: 'reasoning', encrypted_content: 'ENC' }]),
  }
);
const json =
  (status: number, body: object): Upstream =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
const limited = { error: { type: 'rate_limit_exceeded', message: 'slow down' } };
const rejected = { error: { message: 'bad previous_response_id' } };
const invalid = { error: { message: 'nope' } };

const ask = { role: 'user', content: 'hi' };
const toolTurn = [
  ask,
  { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'f', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'y' }] },
];

describe('openai-responses-bridge: upstream sends and retries', () => {
  let server: OpenAIResponsesBridgeServer | undefined;
  let sent: Array<Record<string, unknown>>;
  let warnings: string[];
  let unsubscribe: () => void;
  let originalConfig: ReturnType<typeof getLoggerConfig>;

  beforeEach(() => {
    originalConfig = getLoggerConfig();
    configureLogger({
      level: LogLevel.WARN,
      filter: ['hyperneo:daemon:openai-responses-bridge-server'],
    });
    sent = [];
    warnings = [];
    unsubscribe = subscribeToStructuredLogs((event) => warnings.push(event.message));
  });

  afterEach(() => {
    server?.stop();
    server = undefined;
    unsubscribe();
    configureLogger(originalConfig);
  });

  async function start(...replies: Upstream[]) {
    server = await createOpenAIResponsesBridgeServer({
      auth: {
        source: 'api_key',
        apiKey: 'sk-test',
        refreshAuthTokens: async () => ({ accessToken: 'next', accountId: 'a' }),
      },
      models: [],
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        const reply = replies[sent.length - 1];
        if (!reply) throw new Error('upstream down');
        return reply();
      }) as typeof fetch,
    });
  }

  async function post(messages: object[]) {
    const res = await fetch(`http://127.0.0.1:${server!.port}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 16, messages }),
    });
    return { status: res.status, text: await res.text() };
  }

  const logged = (part: string) => warnings.some((message) => message.includes(part));
  const continued = () => sent.map((body) => body.previous_response_id);
  const replayed = () => sent.map((body) => JSON.stringify(body.input).includes('ENC'));

  it('resends full history once when previous_response_id is rejected', async () => {
    await start(toolCall, json(400, rejected), answer);
    await post([ask]);
    expect((await post(toolTurn)).status).toBe(200);
    expect(continued()).toEqual([undefined, 'resp_tool', undefined]);
    expect(logged('endpoint rejects previous_response_id, retrying with full history')).toBe(true);
  });

  it('fails a continuation 400 for another reason without resending', async () => {
    await start(toolCall, json(400, invalid));
    await post([ask]);
    const res = await post(toolTurn);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text).error).toEqual({ type: 'invalid_request_error', message: 'nope' });
    expect(sent).toHaveLength(2);
    expect(logged('upstream rejected request (HTTP 400)')).toBe(true);
  });

  it('labels a retryable continuation 400', async () => {
    await start(toolCall, json(400, limited));
    await post([ask]);
    expect((await post(toolTurn)).status).toBe(429);
    expect(sent).toHaveLength(2);
    expect(
      logged('normalized continuation 400 to retryable rate_limit_error (429): slow down')
    ).toBe(true);
  });

  it('labels a retryable reasoning 400 and keeps the reasoning', async () => {
    await start(reasoned, json(400, limited));
    await post([ask]);
    expect((await post([ask])).status).toBe(429);
    expect(sent).toHaveLength(2);
    expect(logged('normalized reasoning 400 to retryable rate_limit_error (429): slow down')).toBe(
      true
    );
  });

  it('resends once without reasoning and does not refresh auth on the resend', async () => {
    await start(reasoned, json(400, invalid), json(401, invalid), answer);
    await post([ask]);
    expect((await post([ask])).status).toBe(401);
    expect(replayed()).toEqual([false, true, false]);
    expect(logged('400 with replayed reasoning present')).toBe(true);
  });

  it('answers 502 when a resend throws', async () => {
    await start(reasoned, json(400, invalid));
    await post([ask]);
    const res = await post([ask]);
    expect(res.status).toBe(502);
    expect(JSON.parse(res.text).error).toEqual({ type: 'api_error', message: 'upstream down' });
    expect(sent).toHaveLength(3);
  });

  it('labels a retryable error status', async () => {
    await start(json(429, limited));
    expect((await post([ask])).status).toBe(429);
    expect(logged('normalized upstream error to retryable rate_limit_error (429): slow down')).toBe(
      true
    );
  });

  it('labels a retryable error inside a 200 body', async () => {
    await start(json(200, limited));
    expect((await post([ask])).status).toBe(429);
    expect(
      logged(
        'normalized 200-with-body upstream error to retryable rate_limit_error (429): slow down'
      )
    ).toBe(true);
  });
});
