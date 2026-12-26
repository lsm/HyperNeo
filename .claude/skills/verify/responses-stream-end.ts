import { strict as assert } from 'node:assert';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { createOpenAIResponsesBridgeServer } from '../../../packages/daemon/src/lib/providers/openai-responses-bridge/server.ts';

assert.equal(process.env.NODE_ENV, 'test');

function event(type: string, data: object) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

const reasoning = { type: 'reasoning', summary: [], encrypted_content: 'fixture' };
const usage = { input_tokens: 5, output_tokens: 3 };
const completed = event('response.completed', { response: { output: [reasoning], usage } });
const incomplete = event('response.incomplete', { response: { output: [reasoning], usage } });
const text = event('response.output_text.delta', { delta: 'answer' });
const tool = event('response.function_call_arguments.done', {
  call_id: 'call_1',
  name: 'lookup',
  arguments: '{}',
});
const scenarios = [
  { name: 'text', frames: text + completed, stop: 'end_turn' },
  { name: 'empty', frames: completed, stop: undefined },
  { name: 'incomplete', frames: incomplete, stop: 'max_tokens' },
  { name: 'incomplete-tool', frames: tool + incomplete, stop: 'tool_use' },
] as const;

const requests: string[] = [];
const logs: string[] = [];
const unsubscribe = subscribeToStructuredLogs(({ level, message, module }) => {
  if (level === 'warn' && module?.endsWith(':openai-responses-bridge-server')) logs.push(message);
});
const emptyWarning =
  'openai-responses: upstream 200 produced an empty stream with no content ' +
  'blocks; surfacing as a retryable server failure instead of an empty end_turn';
let upstreamReply: Response | undefined;
const server = await createOpenAIResponsesBridgeServer({
  auth: { source: 'api_key', apiKey: '' },
  models: [],
  openAIBaseUrl: 'http://upstream.invalid/v1',
  fetchImpl: (async (_url, init) => {
    requests.push(String(init?.body));
    assert(upstreamReply, 'unexpected upstream retry');
    const response = upstreamReply;
    upstreamReply = undefined;
    return response;
  }) as typeof fetch,
});

async function post(sessionId: string, frames: string) {
  upstreamReply = new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  const response = await fetch(`${server.baseUrlForSession!(sessionId)}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const body = (await response.text()).replace(/"id":"msg_[a-z0-9]+"/g, '"id":"msg_fixture"');
  assert.deepEqual(body.match(/^event: message_stop$/gm), ['event: message_stop']);
  assert(body.endsWith('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
  return body;
}

try {
  for (const { name, frames, stop } of scenarios) {
    const reply = await post(name, frames);
    const followup = await post(name, text + completed);
    assert.equal(reply.includes('event: error\n'), stop === undefined);
    assert.equal(reply.includes('event: message_delta\n'), stop !== undefined);
    if (stop) assert(reply.includes(`"stop_reason":"${stop}"`));
    const sent = requests.splice(0);
    assert.equal(sent.length, 2);
    assert.deepEqual(
      JSON.parse(sent[1]).input.filter((item: { type: string }) => item.type === 'reasoning'),
      stop ? [reasoning] : []
    );
    assert.deepEqual(logs, stop ? [] : [emptyWarning]);
    console.log(JSON.stringify({ name, requests: sent, reply, followup, logs: logs.splice(0) }));
  }
} finally {
  unsubscribe();
  server.stop();
}
