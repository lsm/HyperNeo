import { signal } from '@preact/signals';
import type { MessageHub } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../connection-manager.ts';
import { bytesToBase64 } from '../wav.ts';

type StreamText = { streamId?: string; text?: string; finalText?: string; isFinal?: boolean };
type Started = { streamId: string; via?: string };

const VOICE_LIVE_STOP_TIMEOUT_MS = 125_000;
const MAX_CHUNKS_IN_FLIGHT = 32;

const openVoiceLiveStream = (superpipe({})('voice.live-stream.open') as PipelineAPI)
  .input(['hub'])
  .pipe(
    (hub: MessageHub) =>
      hub.request<Started>('voice.stream.start', { encoding: 'pcm16', sampleRate: 16_000 }),
    'hub',
    'started'
  )
  .endAsync('started') as (hub: MessageHub) => Promise<Started>;

const sendVoiceLiveChunk = (superpipe({})('voice.live-stream.chunk') as PipelineAPI)
  .input(['hub', 'streamId', 'offset', 'pcm', 'capturedAt'])
  .pipe(
    (hub: MessageHub, streamId: string, offset: number, pcm: Uint8Array, capturedAt: number) =>
      hub.request('voice.stream.chunk', {
        streamId,
        offset,
        audioBase64: bytesToBase64(pcm),
        capturedAt,
        sentAt: Date.now(),
      }),
    ['hub', 'streamId', 'offset', 'pcm', 'capturedAt'],
    'sent'
  )
  .endAsync('sent') as (
  hub: MessageHub,
  streamId: string,
  offset: number,
  pcm: Uint8Array,
  capturedAt: number
) => Promise<unknown>;

const resumeVoiceLiveStream = (superpipe({})('voice.live-stream.resume') as PipelineAPI)
  .input(['hub', 'streamId'])
  .pipe(
    (hub: MessageHub, streamId: string) =>
      hub.request<{ receivedBytes: number }>('voice.stream.resume', { streamId }),
    ['hub', 'streamId'],
    'resumed'
  )
  .pipe((resumed: { receivedBytes: number }) => resumed.receivedBytes, 'resumed', 'received')
  .endAsync('received') as (hub: MessageHub, streamId: string) => Promise<number>;

const finishVoiceLiveStream = (superpipe({})('voice.live-stream.finish') as PipelineAPI)
  .input(['hub', 'streamId'])
  .pipe(
    (hub: MessageHub, streamId: string) =>
      hub.request<{ text: string }>(
        'voice.stream.stop',
        { streamId },
        { timeout: VOICE_LIVE_STOP_TIMEOUT_MS }
      ),
    ['hub', 'streamId'],
    'finished'
  )
  .pipe(
    (finished: { text?: unknown } | null) =>
      typeof finished?.text === 'string' ? { text: finished.text } : null,
    'finished',
    'result'
  )
  .endAsync('result') as (hub: MessageHub, streamId: string) => Promise<{ text: string } | null>;

const cancelVoiceLiveStream = (superpipe({})('voice.live-stream.cancel') as PipelineAPI)
  .input(['hub', 'streamId'])
  .pipe(
    (hub: MessageHub, streamId: string) =>
      hub.request('voice.stream.cancel', { streamId }).catch(() => null),
    ['hub', 'streamId'],
    'cancelled'
  )
  .endAsync('cancelled') as (hub: MessageHub, streamId: string) => Promise<unknown>;

export class VoiceLiveStream {
  readonly text = signal('');
  readonly finalText = signal('');
  private readonly blocks: { offset: number; pcm: Uint8Array; capturedAt: number }[] = [];
  private total = 0;
  private sent = 0;
  private queued = 0;
  private generation = 0;
  private streamId: string | null = null;
  private opening: Promise<void> | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private paused = false;
  private lost = false;
  private closed = false;
  private readonly unsubscribes: (() => void)[] = [];

  readonly push = (pcm: Uint8Array): void => {
    if (this.closed || this.lost) return;
    this.blocks.push({ offset: this.total, pcm, capturedAt: Date.now() });
    this.total += pcm.byteLength;
    this.opening ??= this.open();
    this.pump();
  };

  async finish(): Promise<{ text: string } | null> {
    this.closed = true;
    await this.opening;
    const hub = connectionManager.getHubIfConnected();
    const streamId = this.streamId;
    let result: { text: string } | null = null;
    try {
      while (this.inFlight.size) await Promise.all(this.inFlight);
      if (hub && streamId && !this.lost && !this.paused && this.sent >= this.total)
        result = await finishVoiceLiveStream(hub, streamId);
    } catch {
      result = null;
    }
    this.release();
    const current = connectionManager.getHubIfConnected();
    if (!result && current && streamId) await cancelVoiceLiveStream(current, streamId);
    return result;
  }

  async cancel(): Promise<void> {
    this.closed = true;
    await this.opening;
    const hub = connectionManager.getHubIfConnected();
    const streamId = this.streamId;
    this.release();
    if (hub && streamId) await cancelVoiceLiveStream(hub, streamId);
  }

  private async open(): Promise<void> {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) {
      this.lost = true;
      return;
    }
    try {
      const { streamId, via } = await openVoiceLiveStream(hub);
      this.streamId = streamId;
      if (via !== 'streaming') {
        this.lost = true;
        await cancelVoiceLiveStream(hub, streamId);
        return;
      }
      this.unsubscribes.push(
        hub.onEvent<StreamText>('voice.stream.text', (event) => {
          if (event?.streamId === streamId && typeof event.text === 'string') {
            this.finalText.value = event.finalText ?? (event.isFinal ? event.text : '');
            this.text.value = event.text;
          }
        }),
        hub.onConnection((state) => {
          if (state !== 'connected') this.paused = true;
          else if (this.paused) void this.resume(hub, streamId);
        })
      );
      this.pump();
    } catch {
      this.lost = true;
    }
  }

  private async resume(hub: MessageHub, streamId: string): Promise<void> {
    try {
      const received = await resumeVoiceLiveStream(hub, streamId);
      this.generation += 1;
      this.sent = received;
      this.queued = received;
      this.paused = false;
      this.pump();
    } catch {
      this.lost = true;
    }
  }

  private pump(): void {
    const streamId = this.streamId;
    if (!streamId || this.paused || this.lost) return;
    while (this.queued < this.total && this.inFlight.size < MAX_CHUNKS_IN_FLIGHT) {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) {
        this.paused = true;
        return;
      }
      const pending = this.blocks.filter(
        ({ offset, pcm }) => offset + pcm.byteLength > this.queued
      );
      const offset = pending[0].offset;
      const end = this.total;
      const pcm = new Uint8Array(end - offset);
      for (const block of pending) pcm.set(block.pcm, block.offset - offset);
      const generation = this.generation;
      const request: Promise<void> = sendVoiceLiveChunk(
        hub,
        streamId,
        offset,
        pcm,
        pending[0].capturedAt
      )
        .then(
          () => {
            if (generation === this.generation) this.sent = Math.max(this.sent, end);
          },
          () => {
            if (generation !== this.generation) return;
            if (this.paused || !connectionManager.getHubIfConnected()) this.paused = true;
            else this.lost = true;
          }
        )
        .finally(() => {
          this.inFlight.delete(request);
          this.pump();
        });
      this.inFlight.add(request);
      this.queued = end;
    }
  }

  private release(): void {
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
  }
}
