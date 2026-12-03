import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const ROUND = 'You are one round of a long-running goal.';
type Body = { stream?: boolean; messages?: { role?: string; content?: unknown }[]; tools?: { name: string }[] };

function nextBlock(body: Body) {
  const invoke = body.tools?.find((tool) => tool.name.endsWith('hyperneo-operations__invoke'));
  const messages = body.messages ?? [];
  const promptAt = messages.findLastIndex((message) => message.role === 'user' && JSON.stringify(message.content).includes(ROUND));
  const stepAt = messages.findLastIndex((message) => message.role === 'user' && JSON.stringify(message.content).includes('This todo is a step of a goal.') && JSON.stringify(message.content).includes('Run the invoice fixture.'));
  const search = () => ({ type: 'tool_use', id: `toolu_${Date.now()}_search`, name: 'ToolSearch', input: { query: 'select:mcp__hyperneo-operations__invoke', max_results: 1 } });
  const call = (name: string, input: unknown) => ({ type: 'tool_use', id: `toolu_${Date.now()}_invoke`, name: invoke!.name, input: { name, input } });
  const calledSince = (at: number, name: string) => messages.slice(at).some((message) => message.role === 'assistant' && JSON.stringify(message.content).includes(name));
  if (stepAt >= 0 && promptAt < 0) {
    if (calledSince(stepAt, 'goal.step.handoff')) return { type: 'text', text: 'I filed the invoice evidence.' };
    if (!invoke) return search();
    const [, stepId] = /goal\.step\.brief \{stepId: [^a-f0-9]+([a-f0-9-]{36})/.exec(JSON.stringify(messages[stepAt].content)) ?? [];
    return calledSince(stepAt, 'goal.step.brief')
      ? call('goal.step.handoff', { stepId, outcome: 'done', handoff: 'Invoice fixture recorded receipt R-42.' })
      : call('goal.step.brief', { stepId });
  }
  if (promptAt < 0) return { type: 'text', text: 'Noted.' };
  const prompt = JSON.stringify(messages[promptAt].content);
  const [, roundId] = /roundId ([0-9a-f-]{36})/.exec(prompt) ?? [];
  const [, revision] = /Revision: (\d+)/.exec(prompt) ?? [];
  const unknown = { observed: 'No current reading.', verdict: 'unknown', from: [] };
  if (prompt.includes('Goal: Verify invoice handoff') && prompt.includes('This is round 1.')) {
    if (calledSince(promptAt, 'goal.round.step')) return { type: 'text', text: 'Handed the invoice fixture to the worker.' };
    if (!invoke) return search();
    return call('goal.round.step', {
      roundId, revision: Number(revision), note: 'Check the invoice fixture.', summary: 'Waiting for the receipt.', measure: unknown,
      steps: [{ title: 'Check the invoice', doneWhen: 'The invoice receipt is recorded', instruction: 'Run the invoice fixture.', plan: false }],
    });
  }
  if (prompt.includes('Goal: Undecided goal')) return { type: 'text', text: 'I am not sure what to do.' };
  const called = messages.slice(promptAt).some((message) => message.role === 'assistant' && JSON.stringify(message.content).includes('goal.round.ask'));
  if (called) return { type: 'text', text: 'Asked the human which city comes first.' };
  if (!invoke)
    return { type: 'tool_use', id: `toolu_${Date.now()}_search`, name: 'ToolSearch', input: { query: 'select:mcp__hyperneo-operations__invoke', max_results: 1 } };
  if (prompt.includes('Goal: Verify invoice handoff')) {
    const [, settleSeq] = /#(\d+) Check the invoice \(done\): Invoice fixture recorded receipt R-42\./.exec(prompt) ?? [];
    if (!settleSeq) throw new Error('The next round did not receive the sequenced invoice handoff');
    return call('goal.round.ask', {
      roundId, revision: Number(revision), note: 'Receipt recorded.', summary: 'The invoice was paid.',
      question: 'Can you confirm that receipt R-42 shows the invoice was paid?',
      measure: { observed: 'Invoice fixture recorded receipt R-42.', verdict: 'met', from: [Number(settleSeq)] },
    });
  }
  return {
    type: 'tool_use', id: `toolu_${Date.now()}_ask`, name: invoke.name,
    input: { name: 'goal.round.ask', input: { roundId, revision: Number(revision), note: 'Need the first city.', summary: 'Three users pay; the city is open.', question: 'Which city do we sell in first?', measure: unknown } },
  };
}

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  res.setHeader('content-type', 'application/json');
  if (req.url?.startsWith('/v1/models')) return res.end(JSON.stringify({ data: [{ id: 'claude-opus-5-5', type: 'model', display_name: 'Claude Opus 5.5', created_at: '2026-01-01T00:00:00Z' }], has_more: false }));
  if (req.url?.startsWith('/v1/messages/count_tokens')) return res.end(JSON.stringify({ input_tokens: 100 }));
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Body;
  const stall = `${process.env.HOME}/goal-round-stalled`;
  if (JSON.stringify(body.messages ?? []).includes('Goal: Restarted goal') && !existsSync(stall)) {
    writeFileSync(stall, new Date().toISOString());
    return;
  }
  const block = nextBlock(body);
  console.log(`${new Date().toISOString()} ${req.url} -> ${block.type} ${'input' in block ? JSON.stringify(block.input).slice(0, 80) : ''}`);
  const message = {
    id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-20250514', content: [block],
    stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 100, output_tokens: 30 },
  };
  if (!body.stream) return res.end(JSON.stringify(message));
  res.setHeader('content-type', 'text/event-stream');
  const event = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  event('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null } });
  event('content_block_start', { type: 'content_block_start', index: 0, content_block: block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' } });
  event('content_block_delta', {
    type: 'content_block_delta', index: 0,
    delta: 'input' in block ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: (block as { text?: string }).text },
  });
  event('content_block_stop', { type: 'content_block_stop', index: 0 });
  event('message_delta', { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 30 } });
  event('message_stop', { type: 'message_stop' });
  res.end();
}).listen(Number(process.env.VERIFY_MOCK_PORT ?? 8000), '127.0.0.1', () =>
  console.log(`scripted goal-round model ready on 127.0.0.1:${process.env.VERIFY_MOCK_PORT ?? 8000}`)
);
