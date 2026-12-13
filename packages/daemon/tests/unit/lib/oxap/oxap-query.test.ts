import { describe, expect, mock, test } from 'bun:test';
import type { SDKMessage, SDKUserMessage } from '@hyperneo/shared/sdk';
import { ContextFetcher } from '../../../../src/lib/agent/context-fetcher';
import { OxapHubRequestError } from '../../../../src/lib/oxap/oxap-hub-client';
import { createOxapQuery, OxapQuery } from '../../../../src/lib/oxap/oxap-query';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createSpaceTables } from '../../helpers/space-test-db';

describe('OxapQuery', () => {
  test.each([
    'matched',
    'terminal',
    'timeout-applied',
    'drop',
    'timeout-drop',
    'invalid_steer_target',
  ])('settles steering from delivery evidence: %s', async (scenario) => {
    const matched = scenario === 'matched' || scenario === 'timeout-applied';
    const dropped = scenario.endsWith('drop');
    const timeout = scenario.startsWith('timeout');
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const prompt = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'request' },
    } as SDKUserMessage;
    const guidance = {
      ...prompt,
      uuid: crypto.randomUUID(),
      message: { role: 'user', content: 'change reply' },
    } as SDKUserMessage;
    const accepted: SDKUserMessage[] = [];
    const refused: SDKUserMessage[] = [];
    const started = Promise.withResolvers<void>();
    const submit = Promise.withResolvers<string>();
    const query = createOxapQuery({
      sessionId: 's1',
      allowSteer: true,
      prompt: (async function* () {
        yield prompt;
      })(),
      onAccepted: async (message) => {
        if (message === guidance) {
          saving.resolve();
          await saved.promise;
        }
        accepted.push(message);
      },
      onRefused: async (message) => {
        refused.push(message);
      },
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel: async () => {},
        steer: async (_session, run, _message, _owner, id) => {
          expect(run).toBe('r1');
          submit.resolve(id);
          if (timeout) throw new OxapHubRequestError('timeout', 'No submit response');
          if (scenario === 'invalid_steer_target')
            throw new OxapHubRequestError(scenario, 'Turn ended');
          return 'submission';
        },
        events: async function* () {
          started.resolve();
          yield { type: 'run.started', id: 'start', payload: {} };
          const request = await submit.promise;
          yield {
            type: 'run.steer.applied',
            id: 'other',
            payload: { request_id: 'other', submission_id: 'submission' },
          };
          if (dropped) return;
          if (!timeout)
            yield {
              type: 'run.steer.applied',
              id: 'wrong',
              payload: { request_id: request, submission_id: 'other' },
            };
          expect(accepted).toEqual([prompt]);
          if (matched)
            yield {
              type: 'run.steer.applied',
              id: 'right',
              payload: { request_id: request, submission_id: 'submission' },
            };
          yield { type: 'run.completed', id: 'end', payload: {} };
        },
      },
    });
    const result = Array.fromAsync(query).catch((error: Error) => error.message);
    await started.promise;
    const applied = query.steer(guidance);
    expect(applied).toBeDefined();
    if (matched) {
      await saving.promise;
      expect(query.hasPendingSteer(guidance.uuid!)).toBe(true);
      saved.resolve();
      await applied;
    } else {
      await expect(applied).rejects.toThrow();
    }
    expect(query.hasPendingSteer(guidance.uuid!)).toBe(false);
    if (dropped) expect(await result).toContain('before run terminal');
    else expect(await result).toBeInstanceOf(Array);
    expect(accepted).toEqual(matched ? [prompt, guidance] : [prompt]);
    expect(refused).toEqual(matched || dropped ? [] : [guidance]);
    expect(query.steer(guidance)).toBeUndefined();
  });

  test('preserves accumulated text when a live query is closed', async () => {
    const prompt = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'request' },
    } as SDKUserMessage;
    const query = createOxapQuery({
      sessionId: 's1',
      prompt: (async function* () {
        yield prompt;
      })(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel: async () => {},
        events: async function* () {
          yield {
            type: 'content.delta',
            id: 'e1',
            payload: { message_id: 'm1', part: { type: 'text', text: 'partial' } },
          };
          await new Promise(() => {});
        },
      },
    });
    const iterator = query[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.type).toBe('stream_event');
    const waiting = iterator.next();
    query.close();
    expect((await waiting).value).toMatchObject({
      type: 'assistant',
      message: { content: [{ text: 'partial' }] },
    });
    expect((await iterator.next()).done).toBe(true);
  });

  test('does not flush a closed query after its attempt becomes stale', async () => {
    let live = true;
    const prompt = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'request' },
    } as SDKUserMessage;
    const query = createOxapQuery({
      sessionId: 's1',
      isLive: () => live,
      prompt: (async function* () {
        yield prompt;
      })(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel: async () => {},
        events: async function* () {
          yield {
            type: 'content.delta',
            id: 'e1',
            payload: { message_id: 'm1', part: { type: 'text', text: 'old' } },
          };
          await new Promise(() => {});
        },
      },
    });
    const iterator = query[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.type).toBe('stream_event');
    const waiting = iterator.next();
    live = false;
    query.close();
    expect((await waiting).done).toBe(true);
  });

  test.each([
    ['end', 'OAP event stream ended before run terminal'],
    ['error', 'synthetic hub failure'],
    ['unsupported', 'permission requests are not supported'],
  ])('delivers accumulated text before an abnormal stream %s', async (ending, expectedError) => {
    const prompt = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'request' },
    } as SDKUserMessage;
    const query = createOxapQuery({
      sessionId: 's1',
      prompt: (async function* () {
        yield prompt;
      })(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel: async () => {},
        events: async function* () {
          yield {
            type: 'content.delta',
            id: 'e1',
            payload: { message_id: 'm1', part: { type: 'text', text: 'partial' } },
          };
          if (ending === 'error') throw new Error('synthetic hub failure');
          if (ending === 'unsupported')
            yield { type: 'action.permission.requested', id: 'e2', payload: {} };
        },
      },
    });
    const received: SDKMessage[] = [];
    const consume = async () => {
      for await (const message of query) received.push(message);
    };
    await expect(consume()).rejects.toThrow(expectedError);
    expect(received.filter((message) => message.type === 'assistant')).toMatchObject([
      { message: { id: 'm1:0', content: [{ type: 'text', text: 'partial' }] } },
    ]);
  });

  test('persists one assistant message for a streamed OAP message', async () => {
    const db = new Database(':memory:');
    try {
      createSpaceTables(db);
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
         VALUES (?, '', ?, ?, 'active', '{}', '{}')`
      ).run('s1', now, now);
      const repository = new SDKMessageRepository(db);
      const prompt = {
        type: 'user',
        session_id: 's1',
        parent_tool_use_id: null,
        message: { role: 'user', content: 'request' },
      } as SDKUserMessage;
      const query = createOxapQuery({
        sessionId: 's1',
        prompt: (async function* () {
          yield prompt;
        })(),
        hub: {
          submit: async () => ({ runId: 'run-1' }),
          cancel: async () => {},
          events: async function* () {
            for (const [index, text] of ['Hello', ' from', ' Codex'].entries()) {
              yield {
                type: 'content.delta',
                id: `event-${index}`,
                payload: {
                  session_id: 's1',
                  run_id: 'run-1',
                  message_id: 'message-1',
                  part: { type: 'text', text },
                },
              };
            }
            yield {
              type: 'run.completed',
              id: 'terminal',
              payload: { final_response: { id: 'message-1', content: 'Hello from Codex' } },
            };
          },
        },
      });
      for await (const message of query) {
        if (message.type !== 'stream_event') {
          expect(repository.saveSDKMessage('s1', message)).toBe(true);
        }
      }
      const assistants = repository
        .getSDKMessages('s1')
        .messages.filter((m) => m.type === 'assistant');
      expect(assistants).toHaveLength(1);
      expect(assistants[0]).toMatchObject({
        message: { content: [{ type: 'text', text: 'Hello from Codex' }] },
      });
    } finally {
      db.close();
    }
  });

  test('keeps event message identities distinct when a restarted hub repeats event and run ids', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'explicit request' },
    } as SDKUserMessage;
    const identities: string[][] = [];
    for (let turn = 0; turn < 2; turn++) {
      const query = createOxapQuery({
        sessionId: 's1',
        prompt: (async function* () {
          yield message;
        })(),
        hub: {
          submit: async () => ({ runId: 'reused-run' }),
          cancel: async () => {},
          events: async function* () {
            yield {
              type: 'content.delta',
              id: 'reused-text',
              payload: { message_id: 'reused-message', part: { type: 'text', text: 'reply' } },
            };
            yield { type: 'run.completed', id: 'reused-terminal', payload: {} };
          },
        },
      });
      const current: string[] = [];
      for await (const result of query) {
        if (result.type !== 'stream_event') current.push(result.uuid);
      }
      identities.push(current);
    }
    expect(identities[0]).toHaveLength(2);
    expect(identities[1]).toHaveLength(2);
    expect(identities[0][0]).not.toBe(identities[1][0]);
    expect(identities[0][1]).not.toBe(identities[1][1]);
  });

  test('does not cancel a completed run while its terminal result is being handled', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    const cancel = mock(async () => {});
    const query = createOxapQuery({
      sessionId: 's1',
      prompt: (async function* () {
        yield message;
      })(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel,
        events: async function* () {
          yield { type: 'run.completed', id: 'end-1', payload: {} };
        },
      },
    });
    const iterator = query[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: 'result' });
    query.close();
    expect(cancel).not.toHaveBeenCalled();
    await iterator.return?.();
  });

  test('cancels a run accepted after its attempt loses ownership', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    let resolveSubmit!: (value: { runId: string }) => void;
    let started!: () => void;
    const submitted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let live = true;
    const cancel = mock(async () => {});
    const events = mock(async function* () {
      yield { type: 'run.completed', id: 'end-1', payload: {} };
    });
    const options = {
      sessionId: 's1',
      prompt: (async function* () {
        yield message;
      })(),
      hub: {
        submit: () => {
          started();
          return new Promise<{ runId: string }>((resolve) => {
            resolveSubmit = resolve;
          });
        },
        events,
        cancel,
      },
      translator: { translate: () => [{ type: 'result' } as SDKMessage] },
      isLive: () => live,
    };
    const query = new OxapQuery(options);
    const next = query[Symbol.asyncIterator]().next();
    await submitted;
    live = false;
    resolveSubmit({ runId: 'r1' });
    expect((await next).done).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s1', 'r1');
    expect(events).not.toHaveBeenCalled();
  });

  test('drops late output after interruption but delivers one cancellation terminal', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    let release!: () => void;
    let listening!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const listeningStarted = new Promise<void>((resolve) => {
      listening = resolve;
    });
    const cancel = mock(async () => {
      release();
    });
    const query = createOxapQuery({
      sessionId: 's1',
      prompt: (async function* () {
        yield message;
      })(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel,
        events: async function* () {
          listening();
          await waiting;
          yield {
            type: 'content.delta',
            id: 'late',
            payload: { part: { type: 'text', text: 'late' } },
          };
          yield { type: 'run.cancelled', id: 'cancelled', payload: { reason: 'cancelled' } };
          yield { type: 'run.failed', id: 'duplicate', payload: {} };
        },
      },
    });
    const messages: SDKMessage[] = [];
    const running = (async () => {
      for await (const item of query) messages.push(item);
    })();
    await listeningStarted;
    await query.interrupt();
    await running;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ type: 'result', is_error: true });
  });

  test('cancels the active run if an event cannot be translated', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    const cancel = mock(async () => {});
    const query = createOxapQuery({
      sessionId: 's1',
      prompt: (async function* () {
        yield message;
      })(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel,
        events: async function* () {
          yield { type: 'content.delta', payload: {} };
        },
      },
    });
    const consume = async () => {
      for await (const item of query) void item;
    };
    await expect(consume()).rejects.toThrow('Invalid OAP event');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s1', 'r1');
  });

  test('the query factory translates text and terminal events afresh for each run', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    const prompt = (async function* () {
      yield message;
      yield message;
    })();
    const submit = mock(async () => ({ runId: `r${submit.mock.calls.length}` }));
    const query = createOxapQuery({
      sessionId: 's1',
      prompt,
      hub: {
        submit,
        cancel: async () => {},
        events: async function* (_session, runId) {
          yield {
            type: 'content.delta',
            id: `${runId}-text`,
            payload: { part: { type: 'text', text: `reply ${runId}` } },
          };
          yield {
            type: 'run.completed',
            id: `${runId}-terminal`,
            payload: { final_response: { content: `reply ${runId}` } },
          };
        },
      },
    });
    expect(query).toBeInstanceOf(OxapQuery);
    const messages: SDKMessage[] = [];
    for await (const item of query) {
      if (item.type !== 'stream_event') messages.push(item);
    }
    expect(messages.map((item) => item.type)).toEqual([
      'assistant',
      'result',
      'assistant',
      'result',
    ]);
    expect(messages[0]).toMatchObject({ message: { content: [{ text: 'reply r1' }] } });
    expect(messages[2]).toMatchObject({ message: { content: [{ text: 'reply r2' }] } });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  test('cancels unsupported free-text questions with a clear error instead of answering', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    const cancel = mock(async () => {});
    const translate = mock(() => []);
    const query = new OxapQuery({
      sessionId: 's1',
      prompt: (async function* () {
        yield message;
      })(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel,
        events: async function* () {
          yield {
            type: 'user.input.requested',
            payload: {
              interaction_id: 'input-1',
              title: 'Synthetic question',
              questions: [{ id: 'q1', prompt: 'Explain?', kind: 'text' }],
            },
          };
        },
      },
      translator: { translate },
    });
    const consume = async () => {
      for await (const item of query) void item;
    };
    await expect(consume()).rejects.toThrow('unsupported text question');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s1', 'r1');
    expect(translate).not.toHaveBeenCalled();
  });

  test('cancels a permission request until permission handling is wired', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    const cancel = mock(async () => {});
    const query = new OxapQuery({
      sessionId: 's1',
      prompt: (async function* () {
        yield message;
      })(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel,
        events: async function* () {
          yield { type: 'action.permission.requested' };
        },
      },
      translator: { translate: () => [] },
    });
    const consume = async () => {
      for await (const item of query) void item;
    };
    await expect(consume()).rejects.toThrow('permission requests are not supported');
    expect(cancel).toHaveBeenCalledWith('s1', 'r1');
  });

  test('yields messages returned by the injected translator in event order', async () => {
    const user = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    const translated = { type: 'result', subtype: 'success' } as SDKMessage;
    async function* prompt() {
      yield user;
    }
    const query = new OxapQuery({
      sessionId: 's1',
      prompt: prompt(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel: async () => {},
        events: async function* () {
          yield { type: 'run.completed' };
        },
      },
      translator: { translate: () => [translated] },
    });
    const messages: SDKMessage[] = [];
    for await (const item of query) messages.push(item);
    expect(messages).toEqual([translated]);
  });
  test('interrupt waits for an in-flight submit before cancelling its run', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    async function* prompt() {
      yield message;
    }
    let admit!: (value: { runId: string }) => void;
    let submitted!: () => void;
    const started = new Promise<void>((resolve) => {
      submitted = resolve;
    });
    const submit = mock(() => {
      submitted();
      return new Promise<{ runId: string }>((resolve) => {
        admit = resolve;
      });
    });
    const cancel = mock(async () => {});
    const query = new OxapQuery({
      sessionId: 's1',
      prompt: prompt(),
      hub: {
        submit,
        cancel,
        events: async function* () {
          yield { type: 'run.cancelled' };
        },
      },
      translator: { translate: () => [] },
    });
    const running = (async () => {
      for await (const item of query) void item;
    })();
    await started;
    const interruption = query.interrupt();
    expect(cancel).not.toHaveBeenCalled();
    admit({ runId: 'r1' });
    await interruption;
    await running;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s1', 'r1');
  });
  test('translates each run before submitting the next prompt', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    async function* prompt() {
      yield message;
      yield message;
    }
    const submit = mock(async () => ({ runId: `r${submit.mock.calls.length}` }));
    const events = mock(async function* (_session: string, runId: string) {
      yield { type: 'run.completed', runId };
    });
    const translate = mock(() => []);
    const query = new OxapQuery({
      sessionId: 's1',
      prompt: prompt(),
      hub: { submit, events, cancel: async () => {} },
      translator: { translate },
    });
    for await (const item of query) void item;
    expect(submit).toHaveBeenCalledTimes(2);
    expect(events.mock.calls.map(([session, run]) => [session, run])).toEqual([
      ['s1', 'r1'],
      ['s1', 'r2'],
    ]);
    expect(translate).toHaveBeenCalledTimes(2);
  });
  test('close cancels the active run and ends a stalled event subscription', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    async function* prompt() {
      yield message;
    }
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cancel = mock(async () => {});
    const events = async function* (_session: string, _run: string, signal: AbortSignal) {
      started();
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      );
    };
    const query = new OxapQuery({
      sessionId: 's1',
      prompt: prompt(),
      hub: { submit: async () => ({ runId: 'r1' }), events, cancel },
      translator: { translate: () => [] },
    });
    const consume = async () => {
      for await (const item of query) void item;
    };
    const running = consume();
    await ready;
    query.close();
    query.close();
    await running;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s1', 'r1');
  });

  test('rejects a stream that ends before a terminal event', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    } as SDKUserMessage;
    async function* prompt() {
      yield message;
    }
    const query = new OxapQuery({
      sessionId: 's1',
      prompt: prompt(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        events: async function* () {
          yield { type: 'content.delta' };
        },
        cancel: async () => {},
      },
      translator: { translate: () => [] },
    });
    const consume = async () => {
      for await (const item of query) void item;
    };
    await expect(consume()).rejects.toThrow('OAP event stream ended before run terminal');
  });
  test('submits each prompt once and cancels the active run once', async () => {
    const message = {
      type: 'user',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'synthetic prompt' },
    } as SDKUserMessage;
    async function* prompt() {
      yield message;
    }
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const submit = mock(async () => ({ runId: 'r1' }));
    const cancel = mock(async () => {
      release();
    });
    const events = mock(async function* () {
      await waiting;
      yield { type: 'run.cancelled' };
    });
    const translate = mock(() => []);
    const query = new OxapQuery({
      sessionId: 's1',
      prompt: prompt(),
      hub: { submit, cancel, events },
      translator: { translate },
    });
    const collected = (async () => {
      for await (const item of query) void item;
    })();
    while (events.mock.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    await Promise.all([query.interrupt(), query.interrupt()]);
    await collected;
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith('s1', message, expect.anything(), expect.any(Function));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s1', 'r1');
    expect(translate).toHaveBeenCalledTimes(1);
  });

  test.each([
    [
      { used_tokens: 54000, window_tokens: 128000 },
      { totalUsed: 54000, totalCapacity: 128000, percentUsed: 42 },
    ],
    [{ used_tokens: 18000 }, { totalUsed: 0, totalCapacity: 0, percentUsed: 0 }],
    [undefined, { totalUsed: 0, totalCapacity: 0, percentUsed: 0 }],
  ])('reports the context ring from OAP session state %j', async (contextUsage, expected) => {
    const query = createOxapQuery({
      sessionId: 's1',
      prompt: (async function* () {})(),
      hub: {
        submit: async () => ({ runId: 'r1' }),
        cancel: async () => {},
        events: async function* () {},
        state: async () => ({ current_model_id: 'gpt-6-luna', context_usage: contextUsage }),
      },
    });
    const info = await new ContextFetcher('s1').fetch(query);
    expect(
      info === null
        ? null
        : {
            totalUsed: info.totalUsed,
            totalCapacity: info.totalCapacity,
            percentUsed: Math.floor(info.percentUsed),
          }
    ).toEqual(expected);
  });
});
