import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  MessageHub,
  MessageHubRouter,
  subscribeToStructuredLogs,
  type StructuredLogEvent,
} from '@hyperneo/shared';
import { NeoSpeech } from '../../../../src/lib/neo/speech.ts';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../../../../src/lib/operations/mcp-adapter.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db.ts';
import { runDbOpOn } from '../../helpers/run-db-op.ts';

import { restartReservation } from '../../../../src/lib/system/restart-reservation.ts';

const sessionId = 'neo:10000000-0000-4000-8000-000000000001';
const human: OperationCaller = {
  source: 'rpc',
  principal: 'local',
  clientId: 'phone',
  device: { deviceId: 'synthetic-phone', kind: 'human' },
};
const neo: OperationCaller = { source: 'mcp', sessionId, role: 'neo' };

describe('spoken replies separate from publications', () => {
  let mailbox: MailboxTestDb;
  let hub: MessageHub;
  let router: MessageHubRouter;
  let registry: ReturnType<typeof createOperationRegistry>;
  let messages: { client: string; message: { data: Record<string, string> } }[];
  let speech: NeoSpeech;
  let disconnected: (id: string) => void;
  let audioController: ReadableStreamDefaultController<Uint8Array>;
  let audioSignal: AbortSignal | null | undefined;
  let synthesis: number;
  let requestedVoice: string | undefined;
  let listeningStates: boolean[];
  let writeGate: (() => Promise<void>) | undefined;
  const call = async (name: string, input: unknown, caller = human) => {
    const result = await invokeOperation(registry, 'neo.speech.' + name, input, caller);
    expect(result.kind).toBe('completed');
    if (result.kind !== 'completed') throw Error('operation failed');
    return result.value as {
      ok: boolean;
      created?: boolean;
      id: string;
      reason?: string;
      state?: string;
      guidance?: string;
    };
  };
  const listen = (enabled = true, caller = human) => call('listen', { sessionId, enabled }, caller);
  const say = (requestId = 'one', text = '好，我查一下。') => call('say', { requestId, text }, neo);

  beforeEach(() => {
    mailbox = createMailboxTestDb();
    mailbox.db.prepare('INSERT INTO sessions(id) VALUES (?)').run(sessionId);
    mailbox.db.exec(
      'CREATE TABLE operation_refusals(operation TEXT,reason TEXT,session_id TEXT,at INTEGER,accepted INTEGER)'
    );
    messages = [];
    hub = new MessageHub();
    router = new MessageHubRouter({ logger: { log() {}, warn() {}, error() {} } });
    hub.registerRouter(router);
    for (const id of ['phone', 'other', 'replacement'])
      router.registerConnection({
        id,
        isOpen: () => true,
        send: (data) => messages.push({ client: id, message: JSON.parse(data) }),
      });
    writeGate = undefined;
    listeningStates = [];
    synthesis = 0;
    hub.onClientDisconnect = (handler) => {
      disconnected = handler;
      return () => {};
    };
    speech = new NeoSpeech(
      hub,
      async (op, args) => {
        await writeGate?.();
        return runDbOpOn(mailbox.db)(op, args);
      },
      (id) => id.startsWith('neo:'),
      'http://127.0.0.1:18555',
      (async (_url, init) => {
        synthesis++;
        requestedVoice = JSON.parse(String(init?.body)).voice;
        audioSignal = init?.signal;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              audioController = controller;
              init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
            },
          }),
          { headers: { 'content-type': 'audio/pcm' } }
        );
      }) as typeof fetch,
      async (_session, enabled) => {
        listeningStates.push(enabled);
      },
      (id) => !!mailbox.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id)
    );
    registry = createOperationRegistry(speech.operations);
  });
  afterEach(async () => {
    await speech.dispose();
    hub.cleanup();
    mailbox.close();
  });

  test('audio listening holds restart across capture gaps, text-only listening does not', async () => {
    await listen();
    expect(speech.restartBusy()).toBe(false);
    await call('listen', { sessionId, enabled: true, audio: true });
    expect(speech.restartBusy()).toBe(true);
    await listen(false);
    expect(speech.restartBusy()).toBe(false);
  });

  test('live queued speech holds restart until terminal ack and ignores old receipts', async () => {
    await listen();
    const saved = await say();
    expect(speech.restartBusy()).toBe(true);
    await call('ack', { sessionId, id: saved.id, state: 'playing' });
    expect(speech.restartBusy()).toBe(true);
    await call('ack', { sessionId, id: saved.id, state: 'played' });
    expect(speech.restartBusy()).toBe(false);
  });

  test('a reserved restart refuses new listeners with a retryable updating result', async () => {
    const held = spyOn(restartReservation, 'remaining').mockReturnValue(100);
    try {
      expect(await call('listen', { sessionId, enabled: true, audio: true })).toMatchObject({
        ok: false,
        reason: 'updating',
        retryable: true,
      });
      expect(speech.restartBusy()).toBe(false);
    } finally {
      held.mockRestore();
    }
  });

  test('an old disconnected receipt cannot hold a new text-only listener', async () => {
    await listen();
    await say();
    writeGate = async () => {
      throw new Error('Synthetic cancellation write failure');
    };
    disconnected('phone');
    await listen();
    writeGate = undefined;
    expect(speech.restartBusy()).toBe(false);
  });

  test('a human input without listening carries the quick-reply note', () => {
    const loaded = {
      inputKind: 'human',
      content: 'Check the synthetic task',
      sendStatus: 'enqueued',
    };
    expect(speech.prepareInput(sessionId, loaded).content).toBe(
      'Check the synthetic task\n\n[listening: no]\nPublish a linked reply to this message in this turn. Answer now if you can. Otherwise publish a short acknowledgment with progress: true and replyTo set to this message ID, then continue.'
    );
  });

  test('a human input while listening asks for a linked reply with spoken', async () => {
    await listen();
    const loaded = {
      inputKind: 'human',
      content: 'Check the synthetic task',
      sendStatus: 'enqueued',
    };
    expect(speech.prepareInput(sessionId, loaded).content).toBe(
      'Check the synthetic task\n\n[listening: yes]\nPublish a linked reply to this message in this turn with spoken. Answer now if you can without calling another tool. Otherwise, before any other tool call, publish one short acknowledgment with progress: true and replyTo set to this message ID, saying what you will check or do and the likely answer if you know it, then continue and report the verified result.'
    );
  });

  test('a slash command reaches the session with nothing appended', async () => {
    await listen();
    const contents: Parameters<typeof speech.prepareInput>[1]['content'][] = [
      '/clear',
      '/autocompact 400k',
      [{ type: 'text', text: '/compact' }],
    ];
    for (const content of contents) {
      const loaded = { inputKind: 'human', content, sendStatus: 'enqueued' };
      expect(speech.prepareInput(sessionId, loaded).content).toEqual(content);
    }
    expect(
      speech.prepareInput(sessionId, {
        inputKind: 'human',
        content: '/Users/example/file.txt',
        sendStatus: 'enqueued',
      }).content
    ).toContain('[listening: yes]');
  });

  test('non-human inputs get no note', async () => {
    for (const listening of [false, true]) {
      await listen(listening);
      for (const inputKind of ['system', 'worker', undefined]) {
        const loaded = { inputKind, content: 'Synthetic update', sendStatus: 'enqueued' };
        expect(speech.prepareInput(sessionId, loaded).content).toBe(
          `Synthetic update\n\n[listening: ${listening ? 'yes' : 'no'}]`
        );
      }
    }
  });

  test('disconnect updates the listening fact only after the last client leaves', async () => {
    await listen();
    await listen(true, { ...human, clientId: 'other' });
    expect(listeningStates).toEqual([true]);
    disconnected('phone');
    await listen(true, { ...human, clientId: 'other' });
    expect(listeningStates).toEqual([true]);
    disconnected('other');
    expect(await say()).toMatchObject({ ok: false, reason: 'voice_replies_off' });
    expect(listeningStates).toEqual([true, false]);
    await listen();
    expect(messages.filter((m) => m.message.data.type === 'say')).toHaveLength(0);
    const ordinary = { content: 'ordinary', sendStatus: 'enqueued' };
    expect(speech.prepareInput('ordinary', ordinary)).toBe(ordinary);
  });

  test("refuses speech from Neo's helper and the nightly review acting as the Neo session", async () => {
    await listen();
    const input = { requestId: 'clone', text: 'hello' };
    expect(
      await invokeOperation(registry, 'neo.speech.say', input, {
        ...neo,
        cloneSessionId: 'neo:clone:one',
      })
    ).toMatchObject({ kind: 'failed', code: 'forbidden' });
    const refused = await call('say', input, { ...neo, cloneSessionId: 'neo:nightly:one' });
    expect(refused).toMatchObject({ ok: false, reason: 'neo_speech_not_available' });
    expect((await say('real')).ok).toBe(true);
  });

  test('successful speech returns model guidance through MCP without repeating the utterance', async () => {
    await listen();
    const handler = createOperationMcpHandler(registry, () => neo);
    const spoken = await handler({
      name: 'neo.speech.say',
      input: { requestId: 'guidance', text: 'PRIVATE_SPOKEN_ACKNOWLEDGMENT' },
    });
    const receipt = JSON.parse(spoken.content[0].text);
    expect(receipt).toMatchObject({ ok: true, state: 'queued' });
    expect(receipt.guidance).toBe(
      'Already sent for speech; no assistant text this turn except a requested transcript/record or required scheduled-wake summary.'
    );
    expect(JSON.stringify(receipt)).not.toContain('PRIVATE_SPOKEN_ACKNOWLEDGMENT');
    const retried = await call(
      'say',
      { requestId: 'guidance', text: 'PRIVATE_SPOKEN_ACKNOWLEDGMENT' },
      neo
    );
    expect(retried.guidance).toBe(receipt.guidance);
    expect(retried.created).toBe(false);
  });

  test('rejected or cancelled speech and non-say operations do not suppress screen replies', async () => {
    expect((await say()).guidance).toBeUndefined();
    expect((await listen()).guidance).toBeUndefined();
    const saved = await say();
    expect(
      (await call('ack', { sessionId, id: saved.id, state: 'cancelled' })).guidance
    ).toBeUndefined();
    const retried = await say();
    expect(retried.state).toBe('cancelled');
    expect(retried.guidance).toBeUndefined();
    expect(
      (await call('preview', { sessionId, requestId: '30000000-0000-4000-8000-000000000001' }))
        .guidance
    ).toBeUndefined();
  });

  test('an unavailable failed-receipt write does not drop the next healthy synthesis', async () => {
    await call('listen', { sessionId, enabled: true, audio: true });
    const first = await say('broken-upstream');
    for (let i = 0; i < 100 && synthesis < 1; i++) await new Promise((done) => setTimeout(done, 1));
    let failedWrites = 0;
    writeGate = async () => {
      writeGate = undefined;
      listeningStates = [];
      failedWrites++;
      throw new Error('Public fixture receipt-write failure');
    };
    audioController.error(new Error('Public fixture upstream failure'));
    for (let i = 0; i < 100 && !failedWrites; i++) await new Promise((done) => setTimeout(done, 1));
    expect(failedWrites).toBe(1);
    expect(
      messages.some(
        (item) => item.message.data.id === first.id && item.message.data.type === 'failed'
      )
    ).toBe(true);
    const next = await say('healthy-after-write-failure');
    for (let i = 0; i < 100 && synthesis < 2; i++) await new Promise((done) => setTimeout(done, 1));
    expect(synthesis).toBe(2);
    expect(
      messages.some(
        (item) => item.message.data.id === next.id && item.message.data.type === 'failed'
      )
    ).toBe(false);
    if (synthesis !== 2) return;
    audioController.enqueue(new Uint8Array([1, 0, 2, 0]));
    audioController.close();
    for (
      let i = 0;
      i < 100 &&
      !messages.some(
        (item) => item.message.data.id === next.id && item.message.data.type === 'end'
      );
      i++
    )
      await new Promise((done) => setTimeout(done, 1));
    expect(
      messages.some(
        (item) => item.message.data.id === next.id && item.message.data.type === 'audio'
      )
    ).toBe(true);
    expect(
      messages.some((item) => item.message.data.id === next.id && item.message.data.type === 'end')
    ).toBe(true);
  });

  test.each([
    ['', 'speech_backend_not_configured'],
    ['http://127.0.0.1:18555', 'speech_backend_unavailable'],
    ['http://example.invalid', 'invalid_speech_backend'],
    ['gpu.example.com', 'invalid_speech_backend'],
    ['https://[invalid', 'invalid_speech_backend'],
  ])('catalog returns a typed rejection for %s', async (base, reason) => {
    const catalog = new NeoSpeech(
      hub,
      runDbOpOn(mailbox.db),
      () => true,
      base,
      (async () => new Response('', { status: 503 })) as typeof fetch
    );
    try {
      const result = await invokeOperation(
        createOperationRegistry(catalog.operations),
        'neo.speech.catalog',
        {},
        human
      );
      expect(result).toMatchObject({ kind: 'completed', value: { ok: false, reason } });
    } finally {
      await catalog.dispose();
    }
  });

  test.each([
    new TypeError('fetch failed'),
    new DOMException('The operation timed out', 'TimeoutError'),
    new DOMException('The operation was aborted', 'AbortError'),
  ])('catalog returns backend unavailable when transport rejects with %s', async (error) => {
    const catalog = new NeoSpeech(
      hub,
      runDbOpOn(mailbox.db),
      () => true,
      'http://127.0.0.1:18555',
      (async () => {
        throw error;
      }) as typeof fetch,
      async (_session, enabled) => {
        listeningStates.push(enabled);
      }
    );
    try {
      expect(
        await invokeOperation(
          createOperationRegistry(catalog.operations),
          'neo.speech.catalog',
          {},
          human
        )
      ).toMatchObject({
        kind: 'completed',
        value: { ok: false, reason: 'speech_backend_unavailable' },
      });
    } finally {
      await catalog.dispose();
    }
  });

  test('catalog still returns voices and keeps unexpected infrastructure errors as failures', async () => {
    for (const available of [true, false]) {
      const catalog = new NeoSpeech(
        hub,
        runDbOpOn(mailbox.db),
        () => true,
        'http://127.0.0.1:18555',
        (async () => {
          if (!available) throw new Error('Public fixture infrastructure fault');
          return Response.json({ data: [{ id: 'ryan' }] });
        }) as typeof fetch,
        async (_session, enabled) => {
          listeningStates.push(enabled);
        }
      );
      try {
        const result = await invokeOperation(
          createOperationRegistry(catalog.operations),
          'neo.speech.catalog',
          {},
          human
        );
        if (available)
          expect(result).toMatchObject({
            kind: 'completed',
            value: { ok: true, catalog: { data: [{ id: 'ryan' }] } },
          });
        else expect(result.kind).toBe('failed');
      } finally {
        await catalog.dispose();
      }
    }
  });

  describe('speech part from voice settings', () => {
    type Seen = { url: string; headers: Record<string, string>; body?: Record<string, unknown> };
    const fakeServer = (respond: (url: URL) => Response) => {
      const seen: Seen[] = [];
      const request = (async (url: URL | string, init?: RequestInit) => {
        seen.push({
          url: url.toString(),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        });
        return respond(new URL(url.toString()));
      }) as typeof fetch;
      return { seen, request };
    };
    const pcm = () =>
      new Response(new Uint8Array([1, 0, 2, 0]), { headers: { 'content-type': 'audio/pcm' } });
    const withPart = (
      part:
        | {
            provider?: 'openai' | 'deepgram';
            endpoint: string;
            key?: string;
            model?: string;
            voice?: string;
          }
        | undefined,
      request: typeof fetch
    ) =>
      new NeoSpeech(
        hub,
        runDbOpOn(mailbox.db),
        (id) => id.startsWith('neo:'),
        'http://127.0.0.1:18555',
        request,
        undefined,
        (id) => !!mailbox.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id),
        undefined,
        undefined,
        undefined,
        undefined,
        async () => part
      );
    const speakOnce = async (speaker: NeoSpeech, voice: string | null = 'alloy') => {
      const parts = createOperationRegistry(speaker.operations);
      await invokeOperation(
        parts,
        'neo.speech.listen',
        { sessionId, enabled: true, audio: true, ...(voice ? { voice } : {}) },
        human
      );
      await invokeOperation(parts, 'neo.speech.say', { requestId: 'part', text: 'Hello.' }, neo);
      for (let i = 0; i < 200 && !messages.some((item) => item.message.data.type === 'end'); i++)
        await new Promise((done) => setTimeout(done, 1));
    };
    const catalogOf = async (speaker: NeoSpeech) =>
      invokeOperation(createOperationRegistry(speaker.operations), 'neo.speech.catalog', {}, human);

    test('synthesis posts the OpenAI shape with the key to the speech part', async () => {
      const server = fakeServer(() => pcm());
      const speaker = withPart(
        { endpoint: 'https://api.openai.com', key: 'sk-speech', model: 'gpt-4o-mini-tts' },
        server.request
      );
      try {
        await speakOnce(speaker);
        expect(server.seen).toHaveLength(1);
        expect(server.seen[0].url).toBe('https://api.openai.com/v1/audio/speech');
        expect(server.seen[0].headers.Authorization).toBe('Bearer sk-speech');
        expect(server.seen[0].body).toEqual({
          model: 'gpt-4o-mini-tts',
          input: 'Hello.',
          voice: 'alloy',
          response_format: 'pcm',
        });
        expect(messages.at(-1)?.message.data).toMatchObject({ type: 'end' });
      } finally {
        await speaker.dispose();
      }
    });

    test.each([
      [null, 'echo'],
      ['alloy', 'alloy'],
    ])(
      'a listener voice of %s speaks with %s over the configured voice',
      async (listener, spoken) => {
        const server = fakeServer(() => pcm());
        const speaker = withPart(
          { endpoint: 'https://api.openai.com', key: 'k', model: 'gpt-4o-mini-tts', voice: 'echo' },
          server.request
        );
        try {
          await speakOnce(speaker, listener);
          expect(server.seen[0].body?.voice).toBe(spoken);
        } finally {
          await speaker.dispose();
        }
      }
    );

    test('the environment fallback keeps vivian when the listener names no voice', async () => {
      const server = fakeServer(() => pcm());
      const speaker = withPart(undefined, server.request);
      try {
        await speakOnce(speaker, null);
        expect(server.seen[0].body?.voice).toBe('vivian');
      } finally {
        await speaker.dispose();
      }
    });

    test('Deepgram speech asks for raw PCM with a Token header and streams it unchanged', async () => {
      const server = fakeServer(
        () =>
          new Response(new Uint8Array([1, 0, 2, 0]), {
            headers: { 'content-type': 'audio/l16;rate=24000' },
          })
      );
      const speaker = withPart(
        { provider: 'deepgram', endpoint: 'https://api.deepgram.com', key: 'dg' },
        server.request
      );
      try {
        await speakOnce(speaker, 'aura-2-thalia-en');
        expect(server.seen[0].url).toBe(
          'https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000&container=none'
        );
        expect(server.seen[0].headers.Authorization).toBe('Token dg');
        expect(server.seen[0].body).toEqual({ text: 'Hello.' });
        const audio = messages.filter((item) => item.message.data.type === 'audio');
        expect(audio.map((item) => item.message.data.pcm)).toEqual(['AQACAA==']);
        expect(messages.at(-1)?.message.data).toMatchObject({ type: 'end' });
      } finally {
        await speaker.dispose();
      }
    });

    test('a WAV container from Deepgram never reaches clients', async () => {
      const wav = new Uint8Array(48);
      wav.set(new TextEncoder().encode('RIFF'), 0);
      wav.set(new TextEncoder().encode('WAVE'), 8);
      const server = fakeServer(
        () => new Response(wav, { headers: { 'content-type': 'audio/l16;rate=24000' } })
      );
      const speaker = withPart(
        {
          provider: 'deepgram',
          endpoint: 'https://api.deepgram.com',
          key: 'dg',
          voice: 'aura-2-thalia-en',
        },
        server.request
      );
      try {
        await speakOnce(speaker, null);
        for (
          let i = 0;
          i < 200 && !messages.some((item) => item.message.data.type === 'failed');
          i++
        )
          await new Promise((done) => setTimeout(done, 1));
        expect(server.seen[0].url).toContain('model=aura-2-thalia-en');
        expect(messages.some((item) => item.message.data.type === 'audio')).toBe(false);
        expect(messages.some((item) => item.message.data.type === 'failed')).toBe(true);
      } finally {
        await speaker.dispose();
      }
    });

    const deepgramChunks = (chunks: Uint8Array[], type = 'audio/l16;rate=24000') =>
      fakeServer(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                controller.close();
              },
            }),
            { headers: { 'content-type': type } }
          )
      );
    const settled = async () => {
      for (
        let i = 0;
        i < 200 && !messages.some((item) => ['end', 'failed'].includes(item.message.data.type));
        i++
      )
        await new Promise((done) => setTimeout(done, 1));
    };
    const deepgramPart = {
      provider: 'deepgram' as const,
      endpoint: 'https://api.deepgram.com',
      key: 'dg',
    };

    test('a WAV header split across chunks never reaches clients', async () => {
      const rest = new Uint8Array(46);
      rest.set(new TextEncoder().encode('FF'), 0);
      rest.set(new TextEncoder().encode('WAVE'), 6);
      const server = deepgramChunks([new TextEncoder().encode('RI'), rest]);
      const speaker = withPart(deepgramPart, server.request);
      try {
        await speakOnce(speaker, 'aura-2-thalia-en');
        await settled();
        expect(messages.some((item) => item.message.data.type === 'audio')).toBe(false);
        expect(messages.some((item) => item.message.data.type === 'failed')).toBe(true);
      } finally {
        await speaker.dispose();
      }
    });

    test('raw PCM split across tiny chunks still reaches clients whole', async () => {
      const server = deepgramChunks([new Uint8Array([1]), new Uint8Array([0, 2, 0])]);
      const speaker = withPart(deepgramPart, server.request);
      try {
        await speakOnce(speaker, 'aura-2-thalia-en');
        await settled();
        const audio = Buffer.concat(
          messages
            .filter((item) => item.message.data.type === 'audio')
            .map((item) => Buffer.from(item.message.data.pcm, 'base64'))
        );
        expect([...audio]).toEqual([1, 0, 2, 0]);
        expect(messages.at(-1)?.message.data).toMatchObject({ type: 'end' });
      } finally {
        await speaker.dispose();
      }
    });

    test('a Deepgram reply that is not raw PCM fails without audio', async () => {
      const server = deepgramChunks([new TextEncoder().encode('{}')], 'application/json');
      const speaker = withPart(deepgramPart, server.request);
      try {
        await speakOnce(speaker, 'aura-2-thalia-en');
        await settled();
        expect(messages.some((item) => item.message.data.type === 'audio')).toBe(false);
        expect(messages.some((item) => item.message.data.type === 'failed')).toBe(true);
      } finally {
        await speaker.dispose();
      }
    });

    test('the Deepgram voice list is its text-to-speech model names', async () => {
      const server = fakeServer(() =>
        Response.json({
          stt: [{ canonical_name: 'nova-3' }],
          tts: [{ canonical_name: 'aura-2-thalia-en' }, { canonical_name: 'aura-2-orion-en' }],
        })
      );
      const speaker = withPart(
        { provider: 'deepgram', endpoint: 'https://api.deepgram.com', key: 'dg' },
        server.request
      );
      try {
        expect(await catalogOf(speaker)).toMatchObject({
          kind: 'completed',
          value: {
            ok: true,
            catalog: { data: [{ id: 'aura-2-thalia-en' }, { id: 'aura-2-orion-en' }] },
          },
        });
        expect(server.seen[0].url).toBe('https://api.deepgram.com/v1/models');
        expect(server.seen[0].headers.Authorization).toBe('Token dg');
      } finally {
        await speaker.dispose();
      }
    });

    test('an empty speech part falls back to the configured base as today', async () => {
      const server = fakeServer(() => pcm());
      const speaker = withPart(undefined, server.request);
      try {
        await speakOnce(speaker);
        expect(server.seen[0].url).toBe('http://127.0.0.1:18555/v1/audio/speech');
        expect(server.seen[0].headers.Authorization).toBeUndefined();
        expect(server.seen[0].body).toEqual({
          input: 'Hello.',
          voice: 'alloy',
          language: 'auto',
          response_format: 'pcm',
        });
      } finally {
        await speaker.dispose();
      }
    });

    test('the voice list comes from the part server when it answers', async () => {
      const server = fakeServer(() => Response.json({ data: [{ id: 'own-voice' }] }));
      const speaker = withPart({ endpoint: 'https://tts.example.com', key: 'k' }, server.request);
      try {
        expect(await catalogOf(speaker)).toMatchObject({
          kind: 'completed',
          value: { ok: true, catalog: { data: [{ id: 'own-voice' }] } },
        });
        expect(server.seen[0].url).toBe('https://tts.example.com/v1/audio/voices');
        expect(server.seen[0].headers.Authorization).toBe('Bearer k');
      } finally {
        await speaker.dispose();
      }
    });

    test("the voice list falls back to OpenAI's published voices", async () => {
      const server = fakeServer(() => new Response('not found', { status: 404 }));
      const speaker = withPart({ endpoint: 'https://api.openai.com', key: 'k' }, server.request);
      try {
        const result = await catalogOf(speaker);
        expect(result).toMatchObject({ kind: 'completed', value: { ok: true } });
        const ids = (
          (result as { value: { catalog: { data: { id: string }[] } } }).value.catalog.data ?? []
        ).map((voice) => voice.id);
        expect(ids).toContain('alloy');
        expect(ids).toContain('nova');
      } finally {
        await speaker.dispose();
      }
    });

    test('a key is never sent to a plain HTTP speech part', async () => {
      const server = fakeServer(() => Response.json({ data: [] }));
      const speaker = withPart({ endpoint: 'http://127.0.0.1:18556', key: 'k' }, server.request);
      try {
        expect(await catalogOf(speaker)).toMatchObject({
          kind: 'completed',
          value: { ok: false, reason: 'invalid_speech_backend' },
        });
        expect(server.seen).toEqual([]);
      } finally {
        await speaker.dispose();
      }
    });
  });

  test('server sends audio before synthesis finishes without blocking MCP or replaying it', async () => {
    await call('listen', { sessionId, enabled: true, audio: true, voice: 'ryan' });
    const saved = await say();
    for (let i = 0; i < 100 && !synthesis; i++) await new Promise((done) => setTimeout(done, 1));
    expect(synthesis).toBe(1);
    audioController.enqueue(new Uint8Array([1, 0, 2, 0]));
    for (let i = 0; i < 100 && messages.length < 2; i++)
      await new Promise((done) => setTimeout(done, 1));
    expect(messages[0].message.data).toMatchObject({ type: 'say', format: 'pcm16' });
    expect(messages[1].message.data).toMatchObject({ type: 'audio', pcm: 'AQACAA==', seq: 0 });
    expect(messages.every((item) => item.client === 'phone')).toBe(true);
    expect(messages.some((item) => item.message.data.type === 'end')).toBe(false);
    expect(await say()).toMatchObject({ created: false });
    audioController.close();
    for (let i = 0; i < 100 && !messages.some((item) => item.message.data.type === 'end'); i++)
      await new Promise((done) => setTimeout(done, 1));
    expect(messages.at(-1)?.message.data).toMatchObject({ type: 'end', seq: 1 });
    expect(await call('ack', { sessionId, id: saved.id, state: 'played' })).toMatchObject({
      state: 'played',
    });
  });
  test('records synthesis boundaries by id without logging speech or audio', async () => {
    const logs: StructuredLogEvent[] = [];
    const unsubscribe = subscribeToStructuredLogs((event) => {
      if (event.module === 'hyperneo:daemon:voice') logs.push(event);
    });
    try {
      await call('listen', { sessionId, enabled: true, audio: true });
      const saved = await say('timing-one', 'PRIVATE_SPEECH_CONTENT');
      for (let i = 0; i < 100 && !synthesis; i++) await new Promise((done) => setTimeout(done, 1));
      expect(logs.some((event) => event.message === 'voice.tts.first_chunk')).toBe(false);
      audioController.enqueue(new Uint8Array([1, 0, 2, 0]));
      audioController.enqueue(new Uint8Array([3, 0, 4, 0]));
      audioController.close();
      for (let i = 0; i < 100 && !messages.some((item) => item.message.data.type === 'end'); i++)
        await new Promise((done) => setTimeout(done, 1));
      await call('ack', { sessionId, id: saved.id, state: 'played' });
      expect(logs.map((event) => event.message)).toEqual([
        'voice.speech.requested',
        'voice.speech.receipt',
        'voice.tts.queued',
        'voice.tts.request_started',
        'voice.tts.first_chunk',
        'voice.tts.first_chunk_sent',
        'voice.tts.finished',
        'voice.speech.receipt',
      ]);
      expect(logs[0].metadata).toMatchObject({
        requestId: 'timing-one',
        speechId: saved.id,
        sessionId,
      });
      for (const event of logs) {
        expect(event.metadata.speechId).toBe(saved.id);
        expect(event.metadata.atMs).toEqual(expect.any(Number));
        expect(
          Object.keys(event.metadata).every((key) =>
            [
              'argTypes',
              'atMs',
              'sessionId',
              'speechId',
              'requestId',
              'clientId',
              'deviceId',
              'state',
            ].includes(key)
          )
        ).toBe(true);
      }
      expect(JSON.stringify(logs)).not.toContain('PRIVATE_SPEECH_CONTENT');
      expect(JSON.stringify(logs)).not.toContain('AQACAA==');
    } finally {
      unsubscribe();
    }
  });
  test('cancelling playback aborts server synthesis and the next request can run', async () => {
    await call('listen', { sessionId, enabled: true, audio: true });
    const saved = await say();
    for (let i = 0; i < 100 && !synthesis; i++) await new Promise((done) => setTimeout(done, 1));
    await call('ack', { sessionId, id: saved.id, state: 'cancelled' });
    expect(audioSignal?.aborted).toBe(true);
    await say('next');
    for (let i = 0; i < 100 && synthesis < 2; i++) await new Promise((done) => setTimeout(done, 1));
    expect(synthesis).toBe(2);
    await listen(false);
  });
  test('no opt-in means no spoken output or saved utterance', async () => {
    expect(await say()).toMatchObject({ ok: false, reason: 'voice_replies_off' });
    expect(messages).toHaveLength(0);
    expect(mailbox.db.prepare('SELECT * FROM operation_refusals').all()).toHaveLength(0);
  });
  test('only the opted-in phone receives speech; an identical retry is not replayed', async () => {
    await listen();
    const saved = await say();
    expect(saved).toMatchObject({ ok: true, created: true, state: 'queued' });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      client: 'phone',
      message: { data: { type: 'say', text: '好，我查一下。' } },
    });
    expect(await say()).toMatchObject({ ok: true, created: false });
    expect(await say('one', 'Changed')).toMatchObject({ ok: false });
    expect(messages).toHaveLength(1);
    expect(mailbox.sdkRows()).toHaveLength(0);
    expect(mailbox.rowCount()).toBe(0);
  });
  test('delivery is distinct from actual playback and only the receiving client may acknowledge it', async () => {
    await listen();
    const saved = await say();
    const input = { sessionId, id: saved.id, state: 'played' };
    expect(await call('ack', input, { ...human, clientId: 'other' })).toMatchObject({ ok: false });
    expect(await call('ack', { ...input, state: 'playing' })).toMatchObject({ state: 'playing' });
    expect(await call('ack', input)).toMatchObject({ state: 'played' });
    expect(await call('ack', { ...input, state: 'playing' })).toMatchObject({ state: 'played' });
    expect(
      JSON.parse(
        (
          mailbox.db
            .prepare('SELECT reason FROM operation_refusals ORDER BY rowid DESC LIMIT 1')
            .get() as { reason: string }
        ).reason
      )
    ).toMatchObject({
      text: '好，我查一下。',
      state: 'played',
    });
  });
  test('a new socket recovers only the latest interrupted reply once for its device', async () => {
    await listen();
    await say('older');
    const latest = await say('latest');
    disconnected('phone');
    await listen(true, {
      ...human,
      clientId: 'other',
      device: { deviceId: 'tablet', kind: 'human' },
    });
    expect(messages).toHaveLength(2);
    await listen(true, { ...human, clientId: 'other' });
    expect(
      messages
        .filter((m) => m.client === 'other' && m.message.data.type === 'say')
        .map((m) => m.message.data.id)
    ).toEqual([latest.id]);
    disconnected('other');
    await listen(true, { ...human, clientId: 'replacement' });
    expect(messages.filter((m) => m.message.data.type === 'say')).toHaveLength(3);
  });

  for (const failure of ['audio', 'end', 'synthesis'] as const) {
    test(`stream failure during ${failure} only recovers interrupted transport`, async () => {
      await call('listen', { sessionId, enabled: true, audio: true });
      const saved = await say();
      for (let i = 0; i < 100 && !synthesis; i++) await new Promise((done) => setTimeout(done, 1));
      audioController.enqueue(new Uint8Array([1, 0, 2, 0]));
      for (let i = 0; i < 100 && messages.at(-1)?.message.data.type !== 'audio'; i++)
        await new Promise((done) => setTimeout(done, 1));
      expect(messages.at(-1)?.message.data.type).toBe('audio');
      const send = spyOn(router, 'sendToClient').mockReturnValueOnce(false);
      try {
        if (failure === 'synthesis') audioController.error(new Error('upstream'));
        else if (failure === 'end') audioController.close();
        else audioController.enqueue(new Uint8Array([3, 0, 4, 0]));
        for (let i = 0; i < 100 && !send.mock.calls.length; i++)
          await new Promise((done) => setTimeout(done, 1));
        expect(send).toHaveBeenCalledTimes(1);
        expect(await say()).toMatchObject({ state: 'failed' });
      } finally {
        send.mockRestore();
      }
      disconnected('phone');
      await listen(true, { ...human, clientId: 'replacement' });
      expect(
        messages.filter((m) => m.client === 'replacement').map((m) => m.message.data.id)
      ).toEqual(failure === 'synthesis' ? [] : [saved.id]);
    });
  }

  test('failed socket sends do not consume the one successful replay', async () => {
    await listen();
    const send = spyOn(router, 'sendToClient')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false);
    try {
      expect(await say('lost', 'Recover this reply')).toMatchObject({
        ok: false,
        reason: 'speech_client_disconnected',
      });
      disconnected('phone');
      await listen(true, { ...human, clientId: 'other' });
      expect(send).toHaveBeenCalledTimes(2);
      expect(messages).toHaveLength(0);
      disconnected('other');
      await listen(true, { ...human, clientId: 'replacement' });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        client: 'replacement',
        message: { data: { type: 'say', text: 'Recover this reply' } },
      });
    } finally {
      send.mockRestore();
    }
  });

  test('a played reply does not uncover an older pending reply on reconnect', async () => {
    await listen();
    await say('older');
    const latest = await say('latest');
    await call('ack', { sessionId, id: latest.id, state: 'played' });
    disconnected('phone');
    await listen(true, { ...human, clientId: 'other' });
    expect(messages).toHaveLength(2);
  });

  test('an interrupted reply expires two minutes after dispatch', async () => {
    await listen();
    await say();
    disconnected('phone');
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    try {
      await listen(true, { ...human, clientId: 'other' });
      expect(messages).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  test('disable cancels pending speech and reconnect does not replay it', async () => {
    await listen();
    const saved = await say();
    await listen(false);
    expect(await say('two')).toMatchObject({ ok: false });
    await listen();
    expect(await say()).toMatchObject({ created: false, state: 'cancelled' });
    expect(messages.filter((m) => m.message.data.type === 'say')).toHaveLength(1);
    expect(
      JSON.parse(
        (
          mailbox.db
            .prepare('SELECT reason FROM operation_refusals ORDER BY rowid DESC LIMIT 1')
            .get() as { reason: string }
        ).reason
      )
    ).toMatchObject({ id: saved.id, state: 'cancelled' });
  });
  test('both listening devices receive the same reply and can stop independently', async () => {
    const other = { ...human, clientId: 'other' };
    const input = { sessionId, enabled: true, audio: true };
    await call('listen', { ...input, voice: 'vivian' });
    await call('listen', { ...input, voice: 'ryan' }, other);
    const saved = await say();
    expect(messages.map(({ client, message }) => [client, message.data.type])).toEqual([
      ['phone', 'say'],
      ['other', 'say'],
    ]);
    for (let i = 0; i < 100 && !synthesis; i++) await new Promise((done) => setTimeout(done, 1));
    expect(synthesis).toBe(1);
    expect(requestedVoice).toBe('ryan');
    audioController.enqueue(new Uint8Array(4));
    for (let i = 0; i < 100 && messages.at(-1)?.message.data.type !== 'audio'; i++)
      await new Promise((done) => setTimeout(done, 1));
    expect(messages.filter(({ message }) => message.data.type === 'audio')).toHaveLength(2);
    await listen(false);
    expect(audioSignal?.aborted).toBe(false);
    audioController.close();
    for (let i = 0; i < 100 && messages.at(-1)?.message.data.type !== 'end'; i++)
      await new Promise((done) => setTimeout(done, 1));
    expect(messages.at(-1)).toMatchObject({
      client: 'other',
      message: { data: { type: 'end', id: saved.id } },
    });
    expect(await call('ack', { sessionId, id: saved.id, state: 'played' }, other)).toMatchObject({
      state: 'played',
    });
  });
  test('a disconnected client cannot displace the active listener', async () => {
    await listen();
    expect(await listen(true, { ...human, clientId: 'gone' })).toMatchObject({
      ok: false,
      reason: 'neo_speech_not_available',
    });
    await say();
    expect(messages.map(({ client, message }) => [client, message.data.type])).toEqual([
      ['phone', 'say'],
    ]);
  });
  test('parallel speech requests respect the bounded playback queue', async () => {
    await listen();
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => say(String(i))));
    expect(results.filter((r) => r.ok)).toHaveLength(4);
    expect(results[4]).toMatchObject({ reason: 'speech_queue_full' });
  });
  test('retrying queued speech remains idempotent when the queue is full', async () => {
    await listen();
    const first = await say('first');
    for (let i = 0; i < 3; i++) await say('fill-' + i);
    expect(await say('first')).toMatchObject({ ok: true, id: first.id, created: false });
    expect(messages.filter((item) => item.message.data.type === 'say')).toHaveLength(4);
  });
  test('a stale disable for the previous composer preserves the current session', async () => {
    const second = 'neo:10000000-0000-4000-8000-000000000002';
    mailbox.db.prepare('INSERT INTO sessions(id) VALUES (?)').run(second);
    await listen();
    await call('listen', { sessionId: second, enabled: true });
    const queued = await call(
      'say',
      { requestId: 'second', text: 'Second session.' },
      { ...neo, sessionId: second }
    );
    await listen(false);
    expect(await call('ack', { sessionId: second, id: queued.id, state: 'playing' })).toMatchObject(
      { state: 'playing' }
    );
    expect(
      await call(
        'say',
        { requestId: 'next', text: 'Still opted in.' },
        { ...neo, sessionId: second }
      )
    ).toMatchObject({ ok: true });
    expect(
      messages
        .filter((item) => item.message.data.type === 'stop')
        .map((item) => item.message.data.sessionId)
    ).toEqual([sessionId]);
  });
  test('disconnect after an in-flight playing acknowledgment leaves a cancelled receipt', async () => {
    await listen();
    const queued = await say();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const blocked = new Promise<void>((done) => {
      release = done;
    });
    writeGate = () => {
      writeGate = undefined;
      listeningStates = [];
      entered();
      return blocked;
    };
    const playing = call('ack', { sessionId, id: queued.id, state: 'playing' });
    await started;
    disconnected('phone');
    await new Promise((done) => setTimeout(done, 20));
    release();
    await playing;
    await say('after-disconnect');
    const rows = mailbox.db
      .prepare('SELECT reason FROM operation_refusals ORDER BY rowid')
      .all() as { reason: string }[];
    expect(
      rows
        .map((row) => JSON.parse(row.reason))
        .filter((row) => row.id === queued.id)
        .at(-1)
    ).toMatchObject({ state: 'cancelled' });
  });
  test('a worker cannot speak as Neo, and an agent cannot enable a phone', async () => {
    await listen();
    expect(
      await call(
        'say',
        { requestId: 'worker', text: 'hello' },
        { ...neo, role: 'direct_task_worker' }
      )
    ).toMatchObject({ ok: false });
    expect(
      await invokeOperation(registry, 'neo.speech.listen', { sessionId, enabled: true }, neo)
    ).toMatchObject({ kind: 'failed', code: 'forbidden' });
  });

  const finished = (id: string, text: string, extra = {}) =>
    ({
      type: 'result',
      subtype: 'success',
      uuid: id,
      result: text,
      is_error: false,
      ...extra,
    }) as SDKMessage;

  test('a human hears the listened worker reply through the existing audio and acknowledgment path', async () => {
    const worker = 'worker-session';
    mailbox.db.prepare('INSERT INTO sessions(id) VALUES (?)').run(worker);
    expect(await call('listen', { sessionId: worker, enabled: true, audio: true })).toMatchObject({
      ok: true,
    });
    expect(listeningStates).toEqual([]);
    const reply = finished(
      'worker-result',
      'The change is ready.\n```sh\nSECRET_TOOL_STEP\n```\nTests pass. You can review it. EXTRA_DETAIL'
    );
    await speech.complete(worker, reply);
    const said = messages.find((item) => item.message.data.type === 'say')!;
    expect(said.client).toBe('phone');
    expect(said.message.data).toMatchObject({
      sessionId: worker,
      text: 'The change is ready. Tests pass. You can review it.',
      format: 'pcm16',
    });
    await speech.complete(worker, reply);
    expect(messages.filter((item) => item.message.data.type === 'say')).toHaveLength(1);
    for (let i = 0; i < 100 && synthesis < 1; i++) await new Promise((done) => setTimeout(done, 1));
    expect(synthesis).toBe(1);
    audioController.enqueue(new Uint8Array([1, 0, 2, 0]));
    audioController.close();
    for (let i = 0; i < 100 && !messages.some((item) => item.message.data.type === 'end'); i++)
      await new Promise((done) => setTimeout(done, 1));
    const audioEvents = messages.filter((item) =>
      ['audio', 'end'].includes(item.message.data.type)
    );
    expect(audioEvents).toHaveLength(2);
    expect(
      audioEvents.every((item) => item.client === 'phone' && item.message.data.sessionId === worker)
    ).toBe(true);
    expect(
      await call('ack', { sessionId: worker, id: said.message.data.id, state: 'played' })
    ).toMatchObject({ ok: true, state: 'played' });
    expect(
      await call(
        'say',
        { requestId: 'no-worker-tool', text: 'Do not speak this' },
        { source: 'mcp', role: 'direct_task_worker', sessionId: worker }
      )
    ).toMatchObject({ ok: false });
  });

  test('switching the composer stops the old session and only the new session is spoken', async () => {
    for (const id of ['worker-a', 'worker-b'])
      mailbox.db.prepare('INSERT INTO sessions(id) VALUES (?)').run(id);
    await listen();
    await call('listen', { sessionId: 'worker-a', enabled: true });
    expect(listeningStates).toEqual([true, false]);
    await speech.complete('worker-a', finished('first', 'First reply.'));
    const first = messages.find((item) => item.message.data.type === 'say')!;
    await call('listen', { sessionId: 'worker-b', enabled: true });
    expect(
      messages
        .filter((item) => item.message.data.type === 'stop')
        .map((item) => item.message.data.sessionId)
    ).toEqual([sessionId, 'worker-a']);
    expect(
      await call('ack', { sessionId: 'worker-a', id: first.message.data.id, state: 'played' })
    ).toMatchObject({ state: 'cancelled' });
    await call('listen', { sessionId: 'worker-a', enabled: false });
    await speech.complete('worker-a', finished('late', 'Old session must be silent.'));
    await speech.complete('worker-b', finished('second', 'Current reply.'));
    expect(
      messages
        .filter((item) => item.message.data.type === 'say')
        .map((item) => item.message.data.text)
    ).toEqual(['First reply.', 'Current reply.']);
  });

  test('only final successful top-level worker results speak, without changing Neo speech', async () => {
    const worker = 'worker-session';
    mailbox.db.prepare('INSERT INTO sessions(id) VALUES (?)').run(worker);
    expect(await call('listen', { sessionId: 'unknown', enabled: true })).toMatchObject({
      ok: false,
    });
    await speech.complete(worker, finished('not-listened', 'No replay.'));
    await listen();
    await speech.complete(
      sessionId,
      finished('neo-final', 'Neo must keep explicit publication/say.')
    );
    await call('listen', { sessionId: worker, enabled: true });
    for (const message of [
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Bash' },
            { type: 'text', text: 'Tool progress' },
          ],
        },
      },
      finished('nested', 'Nested tool reply.', { parent_tool_use_id: 'tool' }),
      finished('failed', 'Failed reply.', { is_error: true }),
      { type: 'result', subtype: 'error_during_execution', errors: ['bad'] },
    ])
      await speech.complete(worker, message as SDKMessage);
    expect(messages.filter((item) => item.message.data.type === 'say')).toEqual([]);
    await speech.complete(worker, finished('long', '说'.repeat(1000)));
    const text = messages.find((item) => item.message.data.type === 'say')!.message.data.text;
    expect(Array.from(text).length).toBeLessThanOrEqual(240);
  });
});
