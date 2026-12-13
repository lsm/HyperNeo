import { describe, expect, it } from 'vitest';
import {
  translateOxapEvent,
  initialOxapTranslatorState,
} from '../../../../src/lib/oxap/oxap-sdk-translator';

describe('translateOxapEvent', () => {
  it('marks only a successfully completed manual compaction', () => {
    const start = translateOxapEvent(initialOxapTranslatorState('session-1'), {
      type: 'run.compaction.started',
      id: 'start',
      payload: { reason: 'requested', compaction_id: 'manual' },
    });
    const end = (id: string, outcome: string) =>
      translateOxapEvent(start.state, {
        type: 'run.compaction.ended',
        id: 'end',
        payload: { compaction_id: id, outcome },
      });
    expect(start.messages).toEqual([]);
    expect(end('manual', 'failed').messages).toEqual([]);
    expect(end('manual', 'cancelled').messages).toEqual([]);
    expect(end('other', 'completed').messages).toEqual([]);
    expect(end('manual', 'completed').messages).toMatchObject([
      { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } },
    ]);
  });

  it('translates text and emits exactly one terminal result', () => {
    const state = initialOxapTranslatorState('session-1');
    const text = translateOxapEvent(state, {
      type: 'content.delta',
      id: 'event-1',
      payload: { part: { type: 'text', text: 'hello' } },
    });
    expect(text.messages[0]).toMatchObject({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } },
    });
    const completed = translateOxapEvent(text.state, {
      type: 'run.completed',
      id: 'event-2',
      payload: { stop_reason: 'end_turn' },
    });
    expect(completed.messages).toMatchObject([
      { type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } },
      { type: 'result', subtype: 'success', is_error: false },
    ]);
    expect(
      translateOxapEvent(completed.state, { type: 'run.completed', id: 'event-3', payload: {} })
        .messages
    ).toEqual([]);
    expect(
      translateOxapEvent(completed.state, {
        type: 'content.delta',
        id: 'event-4',
        payload: { part: { type: 'text', text: 'late' } },
      }).messages
    ).toEqual([]);
  });
  it('fails a run whose whole answer is the Copilot CLI unavailable-model error', () => {
    const cliError = 'Error: Execution failed: Model "gpt-5-mini" is not available.';
    const text = translateOxapEvent(initialOxapTranslatorState('session-1'), {
      type: 'content.delta',
      id: 'event-1',
      payload: { part: { type: 'text', text: cliError } },
    });
    const completed = translateOxapEvent(text.state, {
      type: 'run.completed',
      id: 'event-2',
      payload: { stop_reason: 'end_turn', final_response: { content: cliError } },
    });
    expect(completed.messages).toMatchObject([
      {
        type: 'result',
        is_error: true,
        errors: ['Copilot cannot use model "gpt-5-mini" on this account. Choose another model.'],
      },
    ]);
  });
  it('translates a failed run into an error result', () => {
    const result = translateOxapEvent(initialOxapTranslatorState('session-1'), {
      type: 'run.failed',
      id: 'event-5',
      payload: { error: { message: 'failed' } },
    });
    expect(result.messages[0]).toMatchObject({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['failed'],
    });
  });
  it('coalesces anonymous text deltas and drops unsupported parts', () => {
    const state = initialOxapTranslatorState('session-1');
    const first = translateOxapEvent(state, {
      type: 'content.delta',
      id: 'event-1',
      payload: { part: { type: 'text', text: 'A' } },
    });
    const second = translateOxapEvent(first.state, {
      type: 'content.delta',
      id: 'event-2',
      payload: { part: { type: 'text', text: 'B' } },
    });
    expect(first.messages[0]).toMatchObject({ event: { delta: { text: 'A' } } });
    expect(second.messages[0]).toMatchObject({ event: { delta: { text: 'B' } } });
    expect(first.messages[0]?.uuid).not.toEqual(second.messages[0]?.uuid);
    const done = translateOxapEvent(second.state, {
      type: 'run.completed',
      id: 'end',
      payload: {},
    });
    expect(done.messages).toMatchObject([
      { type: 'assistant', message: { content: [{ text: 'AB' }] } },
      { type: 'result' },
    ]);
    expect(
      translateOxapEvent(state, {
        type: 'content.delta',
        id: 'event-3',
        payload: { part: { type: 'image' } },
      }).messages
    ).toEqual([]);
    expect(state.terminal).toBe(false);
  });
  it('settles a cancelled run once with its reason', () => {
    const cancelled = translateOxapEvent(initialOxapTranslatorState('session-1'), {
      type: 'run.cancelled',
      id: 'event-7',
      payload: { reason: 'native turn interrupted' },
    });
    expect(cancelled.messages).toMatchObject([
      { type: 'result', is_error: true, errors: ['native turn interrupted'] },
    ]);
    expect(
      translateOxapEvent(cancelled.state, { type: 'run.failed', id: 'event-8', payload: {} })
        .messages
    ).toEqual([]);
  });

  it('coalesces interleaved messages and preserves reasoning and text block order', () => {
    const initial = initialOxapTranslatorState('session-1');
    const first = translateOxapEvent(initial, {
      type: 'content.delta',
      id: 'one',
      payload: { message_id: 'message-a', part: { type: 'reasoning', reasoning: 'Think' } },
    });
    const events = [
      { id: 'two', payload: { message_id: 'message-b', part: { type: 'text', text: 'Other' } } },
      {
        id: 'three',
        payload: { message_id: 'message-a', part: { type: 'reasoning', reasoning: ' again' } },
      },
      { id: 'four', payload: { message_id: 'message-a', part: { type: 'text', text: 'The' } } },
      { id: 'five', payload: { message_id: 'message-a', part: { type: 'text', text: ' answer' } } },
      { id: 'six', payload: { message_id: 'message-b', part: { type: 'text', text: ' reply' } } },
    ];
    let state = first.state;
    for (const event of events) {
      const translated = translateOxapEvent(state, { type: 'content.delta', ...event });
      expect(translated.messages[0]?.type).toBe('stream_event');
      state = translated.state;
    }
    expect(initial.pending).toEqual([]);
    expect(first.state.pending[0]?.content).toMatchObject([{ thinking: 'Think' }]);
    const done = translateOxapEvent(state, { type: 'run.completed', id: 'end', payload: {} });
    expect(done.messages).toMatchObject([
      {
        type: 'assistant',
        message: {
          id: 'message-a:0',
          content: [
            { type: 'thinking', thinking: 'Think again' },
            { type: 'text', text: 'The answer' },
          ],
        },
      },
      {
        type: 'assistant',
        message: { id: 'message-b:0', content: [{ type: 'text', text: 'Other reply' }] },
      },
      { type: 'result' },
    ]);
    expect(done.messages[0]?.uuid).not.toBe(done.messages[1]?.uuid);
    expect(done.state.pending).toEqual([]);
  });

  it.each(['run.failed', 'run.cancelled'])('preserves accumulated content before %s', (type) => {
    const partial = translateOxapEvent(initialOxapTranslatorState('session-1'), {
      type: 'content.delta',
      id: 'partial',
      payload: { message_id: 'message-1', part: { type: 'text', text: 'unfinished' } },
    });
    const terminal = translateOxapEvent(partial.state, { type, id: 'end', payload: {} });
    expect(terminal.messages).toMatchObject([
      { type: 'assistant', message: { content: [{ type: 'text', text: 'unfinished' }] } },
      { type: 'result', is_error: true },
    ]);
    expect(translateOxapEvent(terminal.state, { type, id: 'again', payload: {} }).messages).toEqual(
      []
    );
  });

  it('keeps text and tool calls in stream order when a message spans a tool call', () => {
    let state = initialOxapTranslatorState('session-1');
    const messages = [];
    const events = [
      {
        type: 'content.delta',
        id: 'text-1',
        payload: { message_id: 'message-1', part: { type: 'text', text: 'Before. ' } },
      },
      {
        type: 'action.call.started',
        id: 'tool-start',
        payload: { tool_call_id: 'tool-1', name: 'codex.command' },
      },
      {
        type: 'action.call.completed',
        id: 'tool-end',
        payload: { tool_call_id: 'tool-1', result: 'ok' },
      },
      {
        type: 'content.delta',
        id: 'text-2',
        payload: { message_id: 'message-1', part: { type: 'text', text: 'After.' } },
      },
      { type: 'run.completed', id: 'end', payload: {} },
    ];
    for (const event of events) {
      const translated = translateOxapEvent(state, event);
      state = translated.state;
      messages.push(...translated.messages.filter((message) => message.type !== 'stream_event'));
    }
    expect(messages).toMatchObject([
      {
        type: 'assistant',
        message: { id: 'message-1:0', content: [{ type: 'text', text: 'Before. ' }] },
      },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1' }] } },
      {
        type: 'assistant',
        message: { id: 'message-1:1', content: [{ type: 'text', text: 'After.' }] },
      },
      { type: 'result' },
    ]);
  });

  it('flushes pending content once without inventing a terminal result', () => {
    const partial = translateOxapEvent(initialOxapTranslatorState('session-1'), {
      type: 'content.delta',
      id: 'first',
      payload: { message_id: 'message-1', part: { type: 'text', text: 'partial' } },
    });
    const flushed = translateOxapEvent(partial.state, {
      type: 'stream.flush',
      id: 'flush',
      payload: {},
    });
    expect(flushed.messages).toMatchObject([
      {
        type: 'assistant',
        message: { id: 'message-1:0', content: [{ type: 'text', text: 'partial' }] },
      },
    ]);
    expect(
      translateOxapEvent(flushed.state, { type: 'stream.flush', id: 'again', payload: {} }).messages
    ).toEqual([]);
  });

  it('keeps segment identifiers distinct across multiple tool boundaries', () => {
    let state = initialOxapTranslatorState('session-1');
    const messages = [];
    const events = [
      {
        type: 'content.delta',
        id: 'a',
        payload: { message_id: 'm1', part: { type: 'text', text: 'one' } },
      },
      { type: 'action.call.started', id: 'b', payload: { tool_call_id: 't1', name: 'first' } },
      {
        type: 'content.delta',
        id: 'c',
        payload: { message_id: 'm1', part: { type: 'text', text: 'two' } },
      },
      { type: 'action.call.started', id: 'd', payload: { tool_call_id: 't1', name: 'first' } },
      {
        type: 'content.delta',
        id: 'e',
        payload: { message_id: 'm1', part: { type: 'text', text: ' plus' } },
      },
      { type: 'action.call.completed', id: 'f', payload: { tool_call_id: 't1', result: 'ok' } },
      {
        type: 'content.delta',
        id: 'g',
        payload: { message_id: 'm1', part: { type: 'text', text: 'three' } },
      },
      { type: 'run.completed', id: 'h', payload: {} },
    ];
    for (const event of events) {
      const translated = translateOxapEvent(state, event);
      state = translated.state;
      messages.push(
        ...translated.messages.filter(
          (message) =>
            message.type === 'assistant' &&
            message.message.content.some((part) => part.type === 'text')
        )
      );
    }
    expect(messages).toMatchObject([
      { message: { id: 'm1:0', content: [{ text: 'one' }] } },
      { message: { id: 'm1:1', content: [{ text: 'two plus' }] } },
      { message: { id: 'm1:2', content: [{ text: 'three' }] } },
    ]);
    expect(new Set(messages.map((message) => message.uuid)).size).toBe(3);
  });
});

const commandFixture = [
  {
    protocol: 'open-agent-protocol',
    version: '0.1',
    profile: 'open-agent-protocol.agent-control-core',
    type: 'action.call.requested',
    id: 'event-07',
    payload: {
      session_id: 'session-1',
      run_id: 'run-02',
      tool_call_id: 'tool-call-06',
      requested_by: 'codex.app-server',
      execution_owner: 'codex.app-server',
      name: 'codex.command',
      arguments_json: {
        command: 'true',
        cwd: '',
      },
    },
    sequence: 2,
    timestamp_ms: 6,
    session_id: 'session-1',
    run_id: 'run-02',
    tool_call_id: 'tool-call-06',
    capability_revision: 'codex-appserver-0.163.0-oap-v2',
  },
  {
    protocol: 'open-agent-protocol',
    version: '0.1',
    profile: 'open-agent-protocol.agent-control-core',
    type: 'action.call.started',
    id: 'event-08',
    payload: {
      session_id: 'session-1',
      run_id: 'run-02',
      tool_call_id: 'tool-call-06',
      requested_by: 'codex.app-server',
      execution_owner: 'codex.app-server',
      name: 'codex.command',
      arguments_json: {
        command: 'true',
        cwd: '',
      },
    },
    sequence: 3,
    timestamp_ms: 7,
    session_id: 'session-1',
    run_id: 'run-02',
    tool_call_id: 'tool-call-06',
    capability_revision: 'codex-appserver-0.163.0-oap-v2',
  },
  {
    protocol: 'open-agent-protocol',
    version: '0.1',
    profile: 'open-agent-protocol.agent-control-core',
    type: 'action.call.completed',
    id: 'event-09',
    payload: {
      session_id: 'session-1',
      run_id: 'run-02',
      tool_call_id: 'tool-call-06',
      requested_by: 'codex.app-server',
      execution_owner: 'codex.app-server',
      name: 'codex.command',
      result: {
        command: 'true',
        cwd: '',
        exitCode: null,
        output: 'ok',
      },
    },
    sequence: 4,
    timestamp_ms: 8,
    session_id: 'session-1',
    run_id: 'run-02',
    tool_call_id: 'tool-call-06',
    capability_revision: 'codex-appserver-0.163.0-oap-v2',
  },
];
const usageFixture = {
  protocol: 'open-agent-protocol',
  version: '0.1',
  profile: 'open-agent-protocol.agent-control-core',
  type: 'run.completed',
  id: 'event-07',
  payload: {
    session_id: 'session-1',
    run_id: 'run-02',
    final_response: {
      id: 'message-03',
      role: 'assistant',
      content: 'fixture-ok',
    },
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 2500,
      output_tokens: 100,
      total_tokens: 2600,
    },
  },
  sequence: 3,
  timestamp_ms: 7,
  session_id: 'session-1',
  run_id: 'run-02',
  capability_revision: 'codex-appserver-0.163.0-oap-v2',
};

describe('translateOxapEvent tool and usage fixtures', () => {
  it('pairs requested and completed calls without duplicating started events', () => {
    const [requested, started, completed] = commandFixture;
    const first = translateOxapEvent(initialOxapTranslatorState('session-1'), requested);
    expect(first.messages).toMatchObject([
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool-call-06',
              name: 'codex.command',
              input: { command: 'true', cwd: '' },
            },
          ],
        },
      },
    ]);
    const next = translateOxapEvent(first.state, started);
    expect(next.messages).toEqual([]);
    const last = translateOxapEvent(next.state, completed);
    expect(last.messages).toMatchObject([
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-call-06',
              content: '{"command":"true","cwd":"","exitCode":null,"output":"ok"}',
            },
          ],
        },
      },
    ]);
    expect(translateOxapEvent(last.state, completed).messages).toEqual([]);
  });
  it('reports the started model and elapsed time without fabricating a cost', () => {
    const started = translateOxapEvent(initialOxapTranslatorState('session-1'), {
      type: 'run.started',
      id: 'started',
      payload: { model_id: 'gpt-6-luna', started_at_ms: 100 },
    });
    const text = translateOxapEvent(started.state, {
      type: 'content.delta',
      id: 'text',
      payload: { part: { type: 'text', text: 'Hello' } },
    });
    const terminal = { ...usageFixture, timestamp_ms: 1800 };
    const ended = translateOxapEvent(text.state, terminal);
    expect(ended.messages).toMatchObject([
      { type: 'assistant', message: { model: 'gpt-6-luna' } },
      { type: 'result', duration_ms: 1700, num_turns: 1, usage: { output_tokens: 100 } },
    ]);
    expect(ended.messages[1]).not.toHaveProperty('total_cost_usd');
    expect(ended.messages[1]).not.toHaveProperty('duration_api_ms');
  });

  it('preserves fixture usage on the terminal result', () => {
    expect(
      translateOxapEvent(initialOxapTranslatorState('session-1'), usageFixture).messages
    ).toMatchObject([{ type: 'result', usage: { input_tokens: 2500, output_tokens: 100 } }]);
  });
  it('translates an OAP reasoning content part as SDK thinking', () => {
    const event = {
      type: 'content.delta',
      id: 'reason-1',
      payload: {
        session_id: 'session-1',
        run_id: 'run-02',
        message_id: 'message-03',
        part: { type: 'reasoning', reasoning: 'consider options' },
      },
    };
    const partial = translateOxapEvent(initialOxapTranslatorState('session-1'), event);
    expect(partial.messages).toMatchObject([
      {
        type: 'stream_event',
        event: { delta: { type: 'thinking_delta', thinking: 'consider options' } },
      },
    ]);
    const done = translateOxapEvent(partial.state, {
      type: 'run.completed',
      id: 'end',
      payload: {},
    });
    expect(done.messages).toMatchObject([
      {
        type: 'assistant',
        message: {
          id: 'message-03:0',
          content: [{ type: 'thinking', thinking: 'consider options' }],
        },
      },
      { type: 'result' },
    ]);
  });
});

describe('translateOxapEvent tool lifecycle', () => {
  it('keeps interleaved calls distinct and marks failed results', () => {
    const [request] = commandFixture;
    const first = translateOxapEvent(initialOxapTranslatorState('session-1'), request);
    const other = {
      ...request,
      id: 'event-other',
      payload: { ...request.payload, tool_call_id: 'other' },
    };
    const second = translateOxapEvent(first.state, other);
    const failed = translateOxapEvent(second.state, {
      type: 'action.call.failed',
      id: 'failure',
      payload: { tool_call_id: 'tool-call-06', error: { code: 'failed', message: 'no' } },
    });
    expect(failed.messages).toMatchObject([
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-call-06',
              is_error: true,
              content: '{"code":"failed","message":"no"}',
            },
          ],
        },
      },
    ]);
    const completed = translateOxapEvent(failed.state, {
      type: 'action.call.completed',
      id: 'done',
      payload: { tool_call_id: 'other', result: 'ok' },
    });
    expect(completed.messages).toMatchObject([
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'other', is_error: false, content: 'ok' }],
        },
      },
    ]);
    expect(translateOxapEvent(completed.state, other).messages).toEqual([]);
    expect(first.state.tools).toEqual([{ id: 'tool-call-06', settled: false }]);
  });
  it('maps cache and reasoning usage and rejects invalid counts', () => {
    const event = {
      ...usageFixture,
      payload: {
        ...usageFixture.payload,
        usage: {
          input_tokens: 8,
          output_tokens: 5,
          cache_read_input_tokens: 3,
          cache_write_input_tokens: 2,
          reasoning_tokens: 4,
        },
      },
    };
    expect(
      translateOxapEvent(initialOxapTranslatorState('session-1'), event).messages
    ).toMatchObject([
      {
        usage: {
          input_tokens: 8,
          output_tokens: 5,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 2,
          output_tokens_details: { thinking_tokens: 4 },
        },
      },
    ]);
    const invalid = {
      ...event,
      payload: { ...event.payload, usage: { input_tokens: -1, output_tokens: 1.5 } },
    };
    expect(
      translateOxapEvent(initialOxapTranslatorState('session-1'), invalid).messages
    ).toMatchObject([{ usage: { input_tokens: 0, output_tokens: 0 } }]);
  });
  it('creates a pair for a terminal call when its start was not observed', () => {
    const event = { ...commandFixture[2], id: 'isolated' };
    const result = translateOxapEvent(initialOxapTranslatorState('session-1'), event);
    expect(result.messages).toMatchObject([
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tool-call-06', name: 'codex.command' }] },
      },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-call-06' }] },
      },
    ]);
    expect(result.messages[0]?.uuid).not.toEqual(result.messages[1]?.uuid);
  });
  it('retains a null tool argument instead of replacing it', () => {
    const event = {
      ...commandFixture[0],
      payload: { ...commandFixture[0].payload, arguments_json: null },
    };
    expect(
      translateOxapEvent(initialOxapTranslatorState('session-1'), event).messages
    ).toMatchObject([{ message: { content: [{ type: 'tool_use', input: null }] } }]);
  });
});
