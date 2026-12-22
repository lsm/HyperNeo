import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (data: unknown) => void;

const hub = vi.hoisted(() => {
  const events = new Map<string, Handler>();
  const connections = new Set<(state: string) => void>();
  return {
    connected: true,
    events,
    connections,
    request: vi.fn(
      async (
        _method: string,
        _data?: unknown,
        _options?: { timeout: number }
      ): Promise<unknown> => ({})
    ),
    onEvent: vi.fn((method: string, handler: Handler) => {
      events.set(method, handler);
      return () => events.delete(method);
    }),
    onConnection: vi.fn((handler: (state: string) => void) => {
      connections.add(handler);
      return () => connections.delete(handler);
    }),
  };
});

vi.mock('../../connection-manager.ts', () => ({
  connectionManager: { getHubIfConnected: () => (hub.connected ? hub : null) },
}));

import { VoiceLiveStream } from '../voice-live-stream.ts';

const chunks = () =>
  hub.request.mock.calls
    .filter(([method]) => method === 'voice.stream.chunk')
    .map(([, data]) => {
      const { offset, audioBase64 } = data as { offset: number; audioBase64: string };
      return { offset, bytes: atob(audioBase64).length };
    });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const setConnected = (connected: boolean) => {
  hub.connected = connected;
  for (const handler of hub.connections) handler(connected ? 'connected' : 'disconnected');
};

beforeEach(() => {
  hub.connected = true;
  hub.events.clear();
  hub.connections.clear();
  hub.request.mockReset().mockImplementation(async (method: string) => {
    if (method === 'voice.stream.start') return { streamId: 'live-1', via: 'streaming' };
    if (method === 'voice.stream.stop') return { text: 'streamed words' };
    if (method === 'voice.stream.resume') return { receivedBytes: 4 };
    return { ok: true };
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('VoiceLiveStream', () => {
  it('streams blocks at their byte offsets and finishes with the daemon text', async () => {
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    await settle();
    live.push(new Uint8Array(6));
    await settle();
    hub.events.get('voice.stream.text')?.({ streamId: 'live-1', text: 'stream', isFinal: false });
    hub.events.get('voice.stream.text')?.({ streamId: 'other', text: 'not mine', isFinal: false });
    expect(live.text.value).toBe('stream');

    await expect(live.finish()).resolves.toEqual({ text: 'streamed words' });
    expect(hub.request).toHaveBeenCalledWith('voice.stream.start', {
      encoding: 'pcm16',
      sampleRate: 16_000,
    });
    expect(chunks()).toEqual([
      { offset: 0, bytes: 4 },
      { offset: 4, bytes: 6 },
    ]);
    expect(hub.events.size).toBe(0);
  });

  it('waits for batch fallback after the ASR finish deadline', async () => {
    const replyMs = 8_000 + 118_000;
    hub.request.mockImplementation(async (method, _data, options) => {
      if (method === 'voice.stream.start') return { streamId: 'live-1', via: 'streaming' };
      if (method !== 'voice.stream.stop') return { ok: true };
      if (!options) throw new Error('Stop needs a deadline');
      await new Promise((resolve) => setTimeout(resolve, Math.min(replyMs, options.timeout)));
      if (options.timeout <= replyMs) throw new Error('Stop timed out');
      return { text: 'batch transcript', via: 'batch' };
    });

    vi.useFakeTimers();
    try {
      const live = new VoiceLiveStream();
      live.push(new Uint8Array(4));
      const finishing = live.finish();
      await vi.advanceTimersByTimeAsync(replyMs);
      await expect(finishing).resolves.toEqual({ text: 'batch transcript' });
      expect(hub.request).not.toHaveBeenCalledWith('voice.stream.cancel', { streamId: 'live-1' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps segment finality separate from the stream lifecycle', async () => {
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    await settle();
    hub.events.get('voice.stream.text')?.({
      streamId: 'live-1',
      text: 'hello tail',
      finalText: 'hello',
      isFinal: false,
    });
    expect(live.text.value).toBe('hello tail');
    expect((live as unknown as { finalText?: { value: string } }).finalText?.value).toBe('hello');
    live.push(new Uint8Array(4));
    await settle();
    expect(chunks()).toHaveLength(2);
    hub.events.get('voice.stream.text')?.({ streamId: 'live-1', text: 'legacy', isFinal: false });
    expect((live as unknown as { finalText?: { value: string } }).finalText?.value).toBe('');
    await live.cancel();
  });

  it('keeps resuming when a chunk sent before the drop times out after the reconnect', async () => {
    let timeOut: (error: Error) => void = () => {};
    let answerResume: (value: { receivedBytes: number }) => void = () => {};
    let chunkCalls = 0;
    hub.request.mockImplementation(async (method: string) => {
      if (method === 'voice.stream.start') return { streamId: 'live-1', via: 'streaming' };
      if (method === 'voice.stream.stop') return { text: 'streamed words' };
      if (method === 'voice.stream.resume')
        return new Promise((resolve) => {
          answerResume = resolve;
        });
      if (method === 'voice.stream.chunk' && chunkCalls++ === 0)
        return new Promise((_resolve, reject) => {
          timeOut = reject;
        });
      return { ok: true };
    });
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    await settle();
    setConnected(false);
    setConnected(true);
    await settle();
    timeOut(new Error('Request timeout'));
    await settle();
    answerResume({ receivedBytes: 0 });
    await settle();

    await expect(live.finish()).resolves.toEqual({ text: 'streamed words' });
    expect(chunks()).toEqual([
      { offset: 0, bytes: 4 },
      { offset: 0, bytes: 4 },
    ]);
  });

  it('resumes from the byte the daemon last received after a dropped connection', async () => {
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    await settle();
    setConnected(false);
    live.push(new Uint8Array(6));
    live.push(new Uint8Array(2));
    await settle();
    expect(chunks()).toEqual([{ offset: 0, bytes: 4 }]);

    setConnected(true);
    await settle();
    expect(hub.request).toHaveBeenCalledWith('voice.stream.resume', { streamId: 'live-1' });
    await expect(live.finish()).resolves.toEqual({ text: 'streamed words' });
    expect(chunks()).toEqual([
      { offset: 0, bytes: 4 },
      { offset: 4, bytes: 8 },
    ]);
  });

  it('gives up the stream when it cannot be resumed, so the clip is transcribed whole', async () => {
    hub.request.mockImplementation(async (method: string) => {
      if (method === 'voice.stream.start') return { streamId: 'live-1', via: 'streaming' };
      if (method === 'voice.stream.resume') throw new Error('Unknown voice stream');
      return { ok: true };
    });
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    await settle();
    setConnected(false);
    setConnected(true);
    await settle();
    live.push(new Uint8Array(4));

    await expect(live.finish()).resolves.toBeNull();
    expect(hub.request).not.toHaveBeenCalledWith('voice.stream.stop', expect.anything());
    expect(hub.request).toHaveBeenCalledWith('voice.stream.cancel', { streamId: 'live-1' });
  });

  it('falls back to the whole clip when recording started offline', async () => {
    hub.connected = false;
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    hub.connected = true;

    await expect(live.finish()).resolves.toBeNull();
    expect(hub.request).not.toHaveBeenCalled();
  });

  it('keeps sending blocks while an earlier chunk waits for its reply', async () => {
    let answer: () => void = () => {};
    hub.request.mockImplementation(async (method: string) => {
      if (method === 'voice.stream.start') return { streamId: 'live-1', via: 'streaming' };
      if (method === 'voice.stream.chunk' && chunks().length === 1)
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      return { text: 'done' };
    });
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    await settle();
    live.push(new Uint8Array(2));
    live.push(new Uint8Array(2));
    await settle();
    expect(chunks()).toHaveLength(3);
    answer();
    await expect(live.finish()).resolves.toEqual({ text: 'done' });
    expect(chunks()).toEqual([
      { offset: 0, bytes: 4 },
      { offset: 4, bytes: 2 },
      { offset: 6, bytes: 2 },
    ]);
  });

  it('leaves a daemon without live transcription to the whole-clip path', async () => {
    hub.request.mockImplementation(async (method: string) =>
      method === 'voice.stream.start' ? { streamId: 'live-1', via: 'batch' } : { ok: true }
    );
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    await expect(live.finish()).resolves.toBeNull();
    expect(hub.request).toHaveBeenCalledWith('voice.stream.cancel', { streamId: 'live-1' });
    expect(chunks()).toEqual([]);
  });

  it('cancels the daemon stream', async () => {
    const live = new VoiceLiveStream();
    live.push(new Uint8Array(4));
    await live.cancel();
    expect(hub.request).toHaveBeenCalledWith('voice.stream.cancel', { streamId: 'live-1' });
    expect(hub.connections.size).toBe(0);
  });
});
