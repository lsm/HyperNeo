import {
  type StructuredLogEvent,
  subscribeToStructuredLogs,
  type VoiceSettings,
} from '@hyperneo/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { type AsrRelay, createInThreadAsrRelay } from '../../../../src/lib/voice/asr-relay.ts';
import {
  type AsrRelayEvent,
  type AsrRelayOpen,
  startAsrCore,
} from '../../../../src/lib/voice/asr-relay-core.ts';
import { VoiceStream, type VoiceStreamDeps } from '../../../../src/lib/voice/stream-relay.ts';

let server: WebSocketServer;
let port: number;
let messages: string[];
let serverCloses: number[];
let holdUpgrade: boolean;
let acceptUpgrade: (() => void) | null;
let onConnection: (socket: WebSocket) => void;

beforeEach(async () => {
  messages = [];
  serverCloses = [];
  holdUpgrade = false;
  acceptUpgrade = null;
  onConnection = () => {};
  server = new WebSocketServer({
    port: 0,
    verifyClient: (_info: unknown, accept: (ok: boolean) => void) => {
      if (holdUpgrade) acceptUpgrade = () => accept(true);
      else accept(true);
    },
  });
  await new Promise((resolve) => server.once('listening', resolve));
  port = (server.address() as { port: number }).port;
  server.on('connection', (socket) => {
    socket.on('message', (data: Buffer, isBinary) =>
      messages.push(isBinary ? 'audio' : data.toString())
    );
    socket.on('close', (code) => serverCloses.push(code));
    onConnection(socket);
  });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const client of server.clients) client.terminate();
  await new Promise((resolve) => server.close(resolve));
});

describe('the ASR core', () => {
  let events: AsrRelayEvent[];

  const openCore = (protocolName: AsrRelayOpen['protocolName'] = 'deepgram') => {
    events = [];
    return startAsrCore(
      {
        streamId: 'core',
        clientId: 'phone',
        url: `ws://127.0.0.1:${port}/v1/listen`,
        protocolName,
        wsOptions: {},
      },
      (event) => events.push(event)
    );
  };
  const until = (type: AsrRelayEvent['type']) =>
    vi.waitFor(() => expect(events.map((event) => event.type)).toContain(type));
  const diag = (name: string) =>
    events.flatMap((event) => (event.type === 'diag' && event.name === name ? [event] : []));

  const closeMetadata = {
    streamId: 'core',
    clientId: 'phone',
    code: 1000,
    reason: 'normal_closure',
    peerReasonBytes: 0,
  };
  const endMetadata = (closedBy: string) => ({
    ...closeMetadata,
    closedBy,
    durationMs: expect.any(Number),
    sinceLastAudioMs: null,
    sinceLastResultMs: null,
    sinceLastPingMs: null,
    sinceLastPongMs: null,
  });

  test('a socket that opens after abortLateOpen is closed unused and ends as relay-closed', async () => {
    const core = openCore('openai-realtime');
    core.abortLateOpen();
    await until('dead');
    await vi.waitFor(() => expect(serverCloses).toEqual([1000]));
    expect(messages).toEqual([]);
    expect(events).toEqual([
      { type: 'diag', name: 'voice.asr.close', metadata: closeMetadata },
      { type: 'diag', name: 'voice.stream.end', metadata: endMetadata('relay') },
      { type: 'dead' },
    ]);
  });

  test('abortLateOpen on an open socket closes it and ends as relay-closed', async () => {
    const core = openCore();
    await until('opened');
    core.abortLateOpen();
    await until('dead');
    await vi.waitFor(() => expect(serverCloses).toEqual([1000]));
    expect(events).toEqual([
      { type: 'opened' },
      { type: 'diag', name: 'voice.asr.close', metadata: closeMetadata },
      { type: 'diag', name: 'voice.stream.end', metadata: endMetadata('relay') },
      { type: 'dead' },
    ]);
  });

  test('a server close ends as server-closed with the same metadata', async () => {
    onConnection = (socket) => socket.close(1000);
    openCore();
    await until('dead');
    expect(diag('voice.stream.end')[0].metadata).toEqual(endMetadata('server'));
  });

  test('a refused connection reports the socket error with the stream and client', async () => {
    events = [];
    startAsrCore(
      {
        streamId: 'core',
        clientId: 'phone',
        url: 'ws://127.0.0.1:1/v1/listen',
        protocolName: 'deepgram',
        wsOptions: {},
      },
      (event) => events.push(event)
    );
    await until('open_failed');
    expect(diag('voice.asr.error')[0].metadata).toEqual({
      streamId: 'core',
      clientId: 'phone',
      reason: 'socket_error',
      code: 'ECONNREFUSED',
    });
  });

  test('finish gives up after 5 s with ok false and the text heard so far', async () => {
    onConnection = (socket) =>
      socket.send(
        JSON.stringify({
          type: 'Results',
          is_final: false,
          channel: { alternatives: [{ transcript: 'half' }] },
        })
      );
    const core = openCore();
    await until('text');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    core.finish();
    const finished = () => events.filter((event) => event.type === 'finished');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(finished()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(finished()).toEqual([{ type: 'finished', ok: false, text: 'half' }]);
    core.close('relay');
  });
});

describe('a VoiceStream waiting on its relay', () => {
  let logs: StructuredLogEvent[];
  let unsubscribe: () => void;
  let batches: number;

  beforeEach(() => {
    logs = [];
    batches = 0;
    unsubscribe = subscribeToStructuredLogs((event) => {
      if (event.module === 'hyperneo:daemon:voice') logs.push(event);
    });
  });

  afterEach(() => unsubscribe());

  const deps = (createRelay: VoiceStreamDeps['createRelay']): VoiceStreamDeps => ({
    voice: (): VoiceSettings => ({
      enabled: true,
      endpoint: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
      model: 'm',
      streamEndpoint: `ws://127.0.0.1:${port}/v1/listen`,
      allowPrivateNetwork: true,
    }),
    transcribeWav: async () => {
      batches += 1;
      return { action: 'transcribed', text: 'batch text' };
    },
    push: () => {},
    createRelay,
  });

  const stubbed = async () => {
    const commands: string[] = [];
    const close = vi.fn();
    let emit: (event: AsrRelayEvent) => void = () => {};
    const started = await VoiceStream.start(
      'stub',
      deps(() => ({
        post: (command) => commands.push(command.type),
        onMessage: (handler) => {
          emit = handler;
          handler({ type: 'opened' });
        },
        close,
      }))
    );
    if ('error' in started) throw new Error(started.error);
    started.stream.write(new Uint8Array([1, 0]));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const settled: unknown[] = [];
    return {
      stream: started.stream,
      emit: (event: AsrRelayEvent) => emit(event),
      stop: () => void started.stream.stop().then((result) => settled.push(result)),
      settled,
      commands,
      close,
    };
  };
  const metadata = (message: string) => logs.find((event) => event.message === message)?.metadata;
  const fallback = [{ text: 'batch text', via: 'batch' }];

  test('no reply for 8 s drops the relay and records asr_finish_timeout', async () => {
    const { stop, settled, commands, close } = await stubbed();
    stop();
    await vi.advanceTimersByTimeAsync(7_999);
    expect(settled).toEqual([]);
    expect(batches).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual(fallback);
    expect(metadata('voice.stream.close')).toMatchObject({ reason: 'asr_finish_timeout' });
    expect(metadata('voice.stream.stop')).toMatchObject({
      via: 'batch',
      fallbackReason: 'asr_finish_timeout',
      status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(commands).toEqual(['audio', 'finish']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('a relay that dies during finish releases the stop at once', async () => {
    const { stop, settled, emit } = await stubbed();
    stop();
    emit({ type: 'dead' });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual(fallback);
    expect(metadata('voice.stream.stop')).toMatchObject({ fallbackReason: 'asr_incomplete' });
  });

  test('open_failed during finish releases the stop when the relay retires 1 s later', async () => {
    const { stop, settled, emit, close } = await stubbed();
    stop();
    emit({ type: 'open_failed', reason: 'relay worker failed' });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual(fallback);
    expect(close).toHaveBeenCalledTimes(1);
    expect(metadata('voice.stream.stop')).toMatchObject({ fallbackReason: 'asr_incomplete' });
  });

  test('a cancel during finish releases the stop at once', async () => {
    const { stream, stop, settled } = await stubbed();
    stop();
    void stream.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual([{ error: 'Voice stream cancelled' }]);
    expect(batches).toBe(0);
  });

  test('a connection still opening at the 8 s start limit is aborted and never used', async () => {
    holdUpgrade = true;
    const commands: string[] = [];
    let relay: AsrRelay | null = null;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const starting = VoiceStream.start(
      'slow',
      deps((open) => {
        const inner = createInThreadAsrRelay(open);
        relay = inner;
        return {
          post: (command) => {
            commands.push(command.type);
            inner.post(command);
          },
          onMessage: inner.onMessage,
          close: inner.close,
        };
      })
    );
    await vi.waitFor(() => expect(acceptUpgrade).not.toBeNull());
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await starting).toMatchObject({
      via: 'batch',
      fallback: 'no connection within 8000 ms',
    });
    expect(commands).toEqual(['abort-late-open']);
    vi.useRealTimers();
    try {
      acceptUpgrade?.();
      await vi.waitFor(() => expect(serverCloses).toEqual([1000]));
      expect(metadata('voice.stream.end')).toMatchObject({ streamId: 'slow', closedBy: 'relay' });
    } finally {
      (relay as AsrRelay | null)?.close();
    }
  });
});
