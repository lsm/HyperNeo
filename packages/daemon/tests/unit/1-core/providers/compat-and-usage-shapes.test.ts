import { describe, expect, it } from 'bun:test';
import {
  estimateRequestUsage,
  snapshotFromUsageInfo,
} from '../../../../src/lib/providers/anthropic-copilot/context-usage';
import {
  contentBlockStartTextSSE,
  contentBlockStartThinkingSSE,
  contentBlockStartToolUseSSE,
  contentBlockStopSSE,
  errorSSE,
  inputJsonDeltaSSE,
  messageDeltaSSE,
  messageStartSSE,
  messageStopSSE,
  textDeltaSSE,
  thinkingDeltaSSE,
} from '../../../../src/lib/providers/provider-anthropic-compat/translator';

const frame = (type: string, rest: string) => `event: ${type}\ndata: {"type":"${type}"${rest}}\n\n`;

describe('compat translator events', () => {
  it('writes each event with its exact bytes', () => {
    expect([
      contentBlockStartTextSSE(1),
      contentBlockStartThinkingSSE(2),
      contentBlockStartToolUseSSE(3, 'id', 'tool'),
      textDeltaSSE(1, 'a'),
      thinkingDeltaSSE(2, 'b'),
      inputJsonDeltaSSE(3, '{'),
      contentBlockStopSSE(3),
      messageStopSSE(),
      errorSSE('api_error', 'boom'),
    ]).toEqual([
      frame('content_block_start', ',"index":1,"content_block":{"type":"text","text":""}'),
      frame('content_block_start', ',"index":2,"content_block":{"type":"thinking","thinking":""}'),
      frame(
        'content_block_start',
        ',"index":3,"content_block":{"type":"tool_use","id":"id","name":"tool","input":{}}'
      ),
      frame('content_block_delta', ',"index":1,"delta":{"type":"text_delta","text":"a"}'),
      frame('content_block_delta', ',"index":2,"delta":{"type":"thinking_delta","thinking":"b"}'),
      frame(
        'content_block_delta',
        ',"index":3,"delta":{"type":"input_json_delta","partial_json":"{"}'
      ),
      frame('content_block_stop', ',"index":3'),
      frame('message_stop', ''),
      frame('error', ',"error":{"type":"api_error","message":"boom"}'),
    ]);
  });

  it('writes message start and delta with null for unknown usage', () => {
    expect(messageStartSSE('m', 'model', 7)).toBe(
      frame(
        'message_start',
        ',"message":{"id":"m","type":"message","role":"assistant","content":[],"model":"model","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":7,"output_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"model_context_window":null}}'
      )
    );
    expect(messageDeltaSSE('end_turn', { outputTokens: 2 })).toBe(
      frame(
        'message_delta',
        ',"delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":null,"output_tokens":2,"cache_creation_input_tokens":null,"cache_read_input_tokens":null,"model_context_window":null,"thinking_tokens":null}'
      )
    );
  });
});

describe('copilot context usage snapshots', () => {
  it('derives the same fields from reported usage and from a request', () => {
    const reported = snapshotFromUsageInfo('m', {
      currentTokens: 100,
      systemTokens: 10,
      toolDefinitionsTokens: 20,
      messagesLength: 3,
      tokenLimit: 1000,
    });
    const estimated = estimateRequestUsage({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'abcdefgh',
      max_tokens: 0,
    });
    expect(Object.keys(reported)).toEqual(Object.keys(estimated));
    expect(reported).toMatchObject({
      conversationTokens: 70,
      totalTokens: 100,
      currentTokens: 100,
      limit: 1000,
      freeSpaceTokens: 1000 - 100 - reported.bufferTokens,
      messagesLength: 3,
    });
    expect(estimated).toMatchObject({
      systemTokens: 2,
      toolDefinitionsTokens: 0,
      conversationTokens: 8,
      totalTokens: 10,
      promptTokenLimit: 128_000,
      messagesLength: 1,
    });
  });
});
