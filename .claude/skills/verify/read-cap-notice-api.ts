import { createServer } from 'node:http';

type Block = { type?: string; text?: string };
type Message = { role?: string; content?: string | Block[] };

const blocks = (message: Message): Block[] =>
  typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content ?? []);

function nextBlock(messages: Message[]) {
  const asked = messages
    .flatMap((message, index) =>
      message.role === 'user' ? blocks(message).map((block) => ({ index, text: block.text ?? '' })) : []
    )
    .findLast(({ text }) => /CALL \w+ \{.*\}/.test(text));
  if (!asked) return { type: 'text', text: 'Noted.' };
  const after = messages.slice(asked.index + 1);
  if (after.some((message) => blocks(message).some((block) => block.type === 'tool_result')))
    return { type: 'text', text: `MODEL SAW ${JSON.stringify(after)}` };
  const [, name, input] = /CALL (\w+) (\{.*\})/.exec(asked.text)!;
  return { type: 'tool_use', id: `toolu_${crypto.randomUUID()}`, name, input: JSON.parse(input) };
}

const port = Number(process.env.VERIFY_MOCK_PORT ?? 8000);
createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  res.setHeader('content-type', 'application/json');
  if (req.url?.startsWith('/v1/models')) return res.end(JSON.stringify({ data: [], has_more: false }));
  if (req.url?.startsWith('/v1/messages/count_tokens')) return res.end(JSON.stringify({ input_tokens: 100 }));
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { stream?: boolean; messages?: Message[] };
  const block = nextBlock(body.messages ?? []);
  if (block.text?.startsWith('MODEL SAW ')) console.log(block.text);
  const message = {
    id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-20250514',
    content: [block.type === 'text' ? { type: 'text', text: 'Done.' } : block],
    stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 30 },
  };
  if (!body.stream) return res.end(JSON.stringify(message));
  res.setHeader('content-type', 'text/event-stream');
  const event = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: { ...message, content: [], stop_reason: null } });
  event('content_block_start', {
    index: 0,
    content_block: 'input' in block ? { ...block, input: {} } : { type: 'text', text: '' },
  });
  event('content_block_delta', {
    index: 0,
    delta: 'input' in block
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      : { type: 'text_delta', text: 'Done.' },
  });
  event('content_block_stop', { index: 0 });
  event('message_delta', {
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: 30 },
  });
  event('message_stop', {});
  res.end();
}).listen(port, '127.0.0.1', () => console.log(`scripted read-cap model ready on 127.0.0.1:${port}`));
