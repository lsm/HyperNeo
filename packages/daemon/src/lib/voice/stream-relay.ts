import { opusInputDefaults, type OpusInput } from './opus-input.ts';
import {
  MessageHubHandlerError,
  VOICE_MAX_AUDIO_BYTES,
  type VoiceMode,
  type VoiceSettings,
} from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { ProviderCredentialManager } from '../credentials/provider-credential-manager.ts';
import { withVoiceCredentialLock } from '../rpc-handlers/voice-credential-lock.ts';
import {
  asrRelayDefaults,
  type AsrRelay,
  type AsrRelayEvent,
  type AsrRelayFactory,
} from './asr-relay.ts';
import { voiceDiagnostic } from './diagnostics.ts';
import { resolveTranscriptionEndpoint, withTimeout } from './transcribe-fetch.ts';
import type { VoiceTranscribeOutcome } from './transcribe-pipeline.ts';
import { resolveVoiceKey, voiceParts } from './voice-parts.ts';
import { streamProtocol, type StreamProtocol } from './stream-protocols.ts';
import type { ClientEventData } from '../operations/client-event-schemas.ts';

const STREAM_SAMPLE_RATE = 16_000;
const CONNECT_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 8_000;
const FINISH_REPLY_TIMEOUT_MS = 8_000;
const CREDENTIAL_LOOKUP_TIMEOUT_MS = 16_000;

export type VoiceStreamText = ClientEventData<'voice.stream.text'>;

export interface VoiceStreamDeps {
  clientId?: string;
  language?: 'zh' | 'en';
  voice: () => VoiceSettings | undefined;
  credentialManager?: Pick<ProviderCredentialManager, 'getCredentials'>;
  transcribeWav: (wavBase64: string, signal?: AbortSignal) => Promise<VoiceTranscribeOutcome>;
  push: (text: VoiceStreamText) => void;
  createRelay?: AsrRelayFactory;
}

type Gate<T> = { value: T } | { reason: string };

export function voiceMode(voice: VoiceSettings | undefined): VoiceMode {
  if (!voiceParts(voice).live?.endpoint.trim()) return 'batch';
  return voice?.mode === 'batch' || voice?.mode === 'streaming' ? voice.mode : 'auto';
}

export function admitVoiceStream(voice: VoiceSettings | undefined): Gate<VoiceSettings> {
  if (!voice?.enabled) return { reason: 'Voice input is disabled' };
  const recorded = voiceParts(voice).recorded;
  if (!recorded?.endpoint.trim() || !recorded.model.trim())
    return { reason: 'Voice transcription endpoint and model are required' };
  return { value: voice };
}

export function voiceStreamRoute(
  voice: VoiceSettings
): { url: URL; protocol: StreamProtocol } | null {
  const live = voiceParts(voice).live;
  const protocol = streamProtocol(live?.provider);
  const endpoint = live?.endpoint.trim();
  if (!protocol || !endpoint) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return null;
  return { url: protocol.url(url, STREAM_SAMPLE_RATE), protocol };
}

export function voiceStreamTls(voice: VoiceSettings): { ca?: string; rejectUnauthorized: boolean } {
  const ca = voice.tlsCaPem?.trim();
  return { ...(ca ? { ca } : {}), rejectUnauthorized: !voice.allowInsecureTls };
}

export function pcm16Wav(pcm: Uint8Array): Uint8Array {
  const wav = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(wav.buffer);
  const ascii = (offset: number, text: string) =>
    [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + pcm.byteLength, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, STREAM_SAMPLE_RATE, true);
  view.setUint32(28, STREAM_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, pcm.byteLength, true);
  wav.set(pcm, 44);
  return wav;
}

export async function buildAsrRelayOpen(
  streamId: string,
  voice: VoiceSettings,
  url: URL,
  protocol: StreamProtocol,
  deps: VoiceStreamDeps
): Promise<Gate<import('./asr-relay-core.ts').AsrRelayOpen>> {
  try {
    const http = new URL(url);
    http.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    const [resolved] = await resolveTranscriptionEndpoint(
      http,
      voice.allowPrivateNetwork ?? false,
      voice.allowInsecureTls ?? false
    );
    const apiKey = await withVoiceCredentialLock(() =>
      withTimeout(
        resolveVoiceKey(voice, url, deps.credentialManager),
        CREDENTIAL_LOOKUP_TIMEOUT_MS,
        'Voice transcription credential lookup timed out'
      )
    );
    if (apiKey && url.protocol !== 'wss:')
      return { reason: 'Voice API keys are only sent over TLS' };
    const target = new URL(url);
    if (deps.language) target.searchParams.set('language', deps.language);
    target.hostname = resolved.hostname;
    const pinned = target.hostname !== url.hostname;
    const tls = { ...voiceStreamTls(voice), ...(pinned ? { servername: url.hostname } : {}) };
    return {
      value: {
        streamId,
        clientId: deps.clientId,
        url: target.toString(),
        protocolName: voiceParts(voice).live?.provider ?? 'deepgram',
        wsOptions: {
          ...tls,
          tls: { ...tls, ...(pinned ? { serverName: url.hostname } : {}) },
          headers: {
            ...(pinned ? { Host: url.host } : {}),
            ...(apiKey ? { Authorization: protocol.authorization(apiKey) } : {}),
          },
          handshakeTimeout: CONNECT_TIMEOUT_MS,
        },
      },
    };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

async function openAsrRelayWithin(
  streamId: string,
  voice: VoiceSettings,
  url: URL,
  protocol: StreamProtocol,
  deps: VoiceStreamDeps,
  onEvent: (event: AsrRelayEvent) => void,
  onRelay: (relay: AsrRelay) => void
): Promise<Gate<AsrRelay> | { reason: string; relay: AsrRelay | null }> {
  let timedOut = false;
  let created: AsrRelay | null = null;
  const attempt = async (): Promise<
    Gate<AsrRelay> | { reason: string; relay: AsrRelay | null }
  > => {
    const spec = await buildAsrRelayOpen(streamId, voice, url, protocol, deps);
    if ('reason' in spec) return { ...spec, relay: null };
    const relay = (deps.createRelay ?? asrRelayDefaults.create)(spec.value);
    created = relay;
    onRelay(relay);
    const opened = new Promise<Gate<null>>((resolveOpened) => {
      relay.onMessage((event) => {
        if (event.type === 'opened') resolveOpened({ value: null });
        else if (event.type === 'open_failed') resolveOpened({ reason: event.reason });
        onEvent(event);
      });
    });
    if (timedOut) {
      relay.post({ type: 'abort-late-open' });
      return { reason: `no connection within ${START_TIMEOUT_MS} ms`, relay };
    }
    const outcome = await opened;
    return 'reason' in outcome ? { ...outcome, relay } : { value: relay };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<{ reason: string; relay: null }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      created?.post({ type: 'abort-late-open' });
      resolve({ reason: `no connection within ${START_TIMEOUT_MS} ms`, relay: null });
    }, START_TIMEOUT_MS);
  });
  const outcome = await Promise.race([attempt(), expired]);
  clearTimeout(timer);
  return outcome;
}

export const planVoiceStream = (superpipe({})('voice-stream-start') as PipelineAPI)
  .input(['voice'])
  .pipe(admitVoiceStream, 'voice', 'result:plan')
  .pipe(
    (admitted: VoiceSettings) => ({
      voice: admitted,
      mode: voiceMode(admitted),
      route: voiceMode(admitted) === 'batch' ? null : voiceStreamRoute(admitted),
    }),
    'plan',
    'plan'
  )
  .end('plan') as (voice: VoiceSettings | undefined) =>
  | {
      voice: VoiceSettings;
      mode: VoiceMode;
      route: { url: URL; protocol: StreamProtocol } | null;
    }
  | string;

export class VoiceStream {
  private readonly startedAt = Date.now();
  private via: 'streaming' | 'batch' = 'batch';
  private fallbackReason: string | undefined;
  private chunks: Uint8Array[] = [];
  private cancelled = false;
  private readonly fallbackAbort = new AbortController();
  private bytes = 0;
  private codec: OpusInput | null = null;
  private encodedBytes = 0;
  private receivedChunks = 0;
  private inputBytesReceived = 0;
  private lastChunkAt = 0;
  private lastChunkFinishedAt: number | null = null;
  private inputTail: Promise<void> = Promise.resolve();
  private partialOpus = false;
  private queued = { bytes: 0, count: 0 };
  private relay: AsrRelay | null = null;
  private relayAlive = false;
  private finishedWaiter: ((result: { ok: boolean; text: string }) => void) | null = null;
  private retireTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping: Promise<
    { text: string; via: 'streaming' | 'batch' } | { error: string; retryable?: true }
  > | null = null;

  private constructor(
    readonly id: string,
    private readonly deps: VoiceStreamDeps
  ) {}

  static async start(
    id: string,
    deps: VoiceStreamDeps
  ): Promise<
    { stream: VoiceStream; via: 'streaming' | 'batch'; fallback?: string } | { error: string }
  > {
    const plan = planVoiceStream(deps.voice());
    if (typeof plan === 'string') {
      voiceDiagnostic('voice.stream.open', {
        streamId: id,
        clientId: deps.clientId,
        status: 'refused',
        fallbackReason: 'invalid_configuration',
      });
      return { error: plan };
    }
    const openedLog = (status: string, via?: string, fallbackReason?: string) =>
      voiceDiagnostic('voice.stream.open', {
        streamId: id,
        clientId: deps.clientId,
        status,
        via,
        mode: plan.mode,
        route: plan.route ? (voiceParts(plan.voice).live?.provider ?? 'deepgram') : 'batch',
        streamOrigin: plan.route?.url.origin,
        fallbackReason,
      });
    const stream = new VoiceStream(id, deps);
    if (!plan.route) {
      stream.fallbackReason = plan.mode === 'batch' ? undefined : 'no_streaming_route';
      openedLog(plan.mode === 'streaming' ? 'refused' : 'started', 'batch', stream.fallbackReason);
      return plan.mode === 'streaming'
        ? { error: 'The voice endpoint has no streaming transcription route' }
        : {
            stream,
            via: 'batch',
            ...(plan.mode === 'auto' ? { fallback: 'no streaming route' } : {}),
          };
    }
    const opened = await openAsrRelayWithin(
      id,
      plan.voice,
      plan.route.url,
      plan.route.protocol,
      deps,
      (event) => stream.handleRelayEvent(event),
      (relay) => {
        stream.relay = relay;
      }
    );
    if ('value' in opened) stream.relay = opened.value;
    else if ('relay' in opened && opened.relay) stream.relay = opened.relay;
    if ('reason' in opened) {
      stream.fallbackReason = 'asr_unavailable';
      openedLog(plan.mode === 'streaming' ? 'refused' : 'started', 'batch', stream.fallbackReason);
      return plan.mode === 'streaming'
        ? { error: `Streaming transcription is unavailable: ${opened.reason}` }
        : { stream, via: 'batch', fallback: opened.reason };
    }
    stream.via = 'streaming';
    stream.relayAlive = true;
    openedLog('started', 'streaming');
    return { stream, via: 'streaming' };
  }

  private handleRelayEvent(event: AsrRelayEvent): void {
    if (event.type === 'diag') voiceDiagnostic(event.name, event.metadata);
    else if (event.type === 'text')
      this.deps.push({
        streamId: this.id,
        text: event.text,
        finalText: event.finalText,
        isFinal: false,
      });
    else if (event.type === 'finished') {
      const waiter = this.finishedWaiter;
      this.finishedWaiter = null;
      waiter?.({ ok: event.ok, text: event.text });
    } else if (event.type === 'dead') {
      this.relayAlive = false;
      const waiter = this.finishedWaiter;
      this.finishedWaiter = null;
      waiter?.({ ok: false, text: '' });
      this.retireRelay();
    } else if (event.type === 'open_failed') this.retireRelay();
  }

  private retireRelay(): void {
    if (this.retireTimer) return;
    this.retireTimer = setTimeout(() => {
      this.retireTimer = null;
      const waiter = this.finishedWaiter;
      this.finishedWaiter = null;
      waiter?.({ ok: false, text: '' });
      this.relay?.close();
      this.relay = null;
    }, 1_000);
  }

  async enableOpus(): Promise<void> {
    this.codec = await opusInputDefaults.create();
  }

  writeInput(
    select: () => Uint8Array,
    size: number,
    appendEmpty: boolean,
    timing: {
      startedAt: number;
      decodeMs: number;
      offset?: number;
      capturedAt?: unknown;
      sentAt?: unknown;
    } = {
      startedAt: Date.now(),
      decodeMs: 0,
    }
  ): Promise<string | null> {
    const chunkSeq = ++this.receivedChunks;
    const receipt = {
      streamId: this.id,
      chunkSeq,
      bytes: size,
      ...(typeof timing.offset === 'number' &&
      Number.isSafeInteger(timing.offset) &&
      timing.offset >= 0
        ? { offset: timing.offset }
        : {}),
      ...(Number.isFinite(timing.capturedAt) ? { clientCapturedAt: timing.capturedAt } : {}),
      ...(Number.isFinite(timing.sentAt) ? { clientSentAt: timing.sentAt } : {}),
    };
    this.inputBytesReceived += size;
    this.lastChunkAt = timing.startedAt;
    if (this.queued.count === 0 && this.lastChunkFinishedAt !== null) {
      const gapMs = timing.startedAt - this.lastChunkFinishedAt;
      if (gapMs > 1000) voiceDiagnostic('voice.stream.chunk.late', { ...receipt, gapMs });
    }
    let decodeMs = timing.decodeMs;
    const recordDecode = () =>
      voiceDiagnostic('voice.stream.chunk.decode', {
        ...receipt,
        codec: this.codec ? 1 : 0,
        decodeMs,
      });
    if (
      this.codec &&
      (this.queued.bytes + size > VOICE_MAX_AUDIO_BYTES || this.queued.count >= 128)
    ) {
      recordDecode();
      return Promise.resolve('Voice input queue is full; retry after pending chunks finish');
    }
    this.queued.bytes += size;
    this.queued.count++;
    const accept = async () => {
      const audio = select();
      if (!audio.byteLength && !appendEmpty) return null;
      if (!this.codec) return this.write(audio);
      try {
        const decodingAt = performance.now();
        const decoded = await this.codec.decode(audio).finally(() => {
          decodeMs += Math.max(0, performance.now() - decodingAt);
        });
        const refused = decoded.pcm.byteLength ? this.write(decoded.pcm) : null;
        if (refused) throw new MessageHubHandlerError(refused, 'VOICE_STREAM_INVALID_OPUS');
        this.partialOpus = decoded.partial;
        this.encodedBytes += audio.byteLength;
        return null;
      } catch (error) {
        this.cancel();
        throw error instanceof MessageHubHandlerError
          ? error
          : new MessageHubHandlerError(
              error instanceof Error ? error.message : String(error),
              'VOICE_STREAM_INVALID_OPUS'
            );
      }
    };
    const result = (this.codec ? this.inputTail.then(accept) : accept()).finally(() => {
      this.queued.bytes -= size;
      this.queued.count--;
      recordDecode();
      this.lastChunkFinishedAt = Date.now();
    });
    this.inputTail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  stop(): ReturnType<VoiceStream['stopReady']> {
    return this.codec
      ? this.inputTail.then(() =>
          this.partialOpus
            ? { error: 'Incomplete Opus packet', retryable: true as const }
            : this.stopReady()
        )
      : this.stopReady();
  }

  private stopReady(): Promise<
    { text: string; via: 'streaming' | 'batch' } | { error: string; retryable?: true }
  > {
    if (!this.stopping) {
      const stoppingAt = Date.now();
      const audioBytes = this.bytes;
      const record = (status: string, retryable = false) =>
        voiceDiagnostic('voice.stream.stop', {
          streamId: this.id,
          clientId: this.deps.clientId,
          via: this.via,
          status,
          retryable,
          audioBytes,
          audioDurationMs: (audioBytes / (STREAM_SAMPLE_RATE * 2)) * 1000,
          durationMs: Date.now() - this.startedAt,
          stopDurationMs: Date.now() - stoppingAt,
          fallbackReason: this.fallbackReason,
        });
      this.stopping = this.finish()
        .then(
          (result) => {
            record(
              'error' in result ? 'failed' : 'completed',
              'error' in result && result.retryable === true
            );
            if (!('error' in result) || !result.retryable) this.codec?.close();
            return result;
          },
          (error: unknown) => {
            record('failed');
            throw error;
          }
        )
        .finally(() => {
          this.stopping = null;
        });
    }
    return this.stopping;
  }

  private async finish(): Promise<
    { text: string; via: 'streaming' | 'batch' } | { error: string; retryable?: true }
  > {
    if (this.cancelled) return { error: 'Voice stream cancelled' };
    const relay = this.relay;
    const wasAlive = this.relayAlive;
    if (relay && wasAlive) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = new Promise<{ ok: boolean; text: string } | null>((resolve) => {
        this.finishedWaiter = resolve;
        timer = setTimeout(() => resolve(null), FINISH_REPLY_TIMEOUT_MS);
      });
      let result: Awaited<typeof finished>;
      try {
        relay.post({ type: 'finish' });
        result = await finished;
      } finally {
        clearTimeout(timer);
        this.finishedWaiter = null;
      }
      if (!result) {
        this.relay = null;
        relay.close();
      }
      this.closeRelay(result ? 'closed' : 'asr_finish_timeout');
      if (this.cancelled) return { error: 'Voice stream cancelled' };
      if (result?.ok && (result.text || this.bytes === 0)) {
        this.deps.push({ streamId: this.id, text: result.text, isFinal: true });
        return { text: result.text, via: 'streaming' };
      }
      if (this.via === 'streaming')
        this.fallbackReason = result ? 'asr_incomplete' : 'asr_finish_timeout';
    } else if (this.via === 'streaming') this.fallbackReason = 'asr_disconnected';
    this.via = 'batch';
    if (this.bytes === 0) return { error: 'Audio data is empty' };
    const pcm = new Uint8Array(this.bytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      pcm.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const outcome = await this.deps.transcribeWav(
      Buffer.from(pcm16Wav(pcm)).toString('base64'),
      this.fallbackAbort.signal
    );
    if (this.cancelled) return { error: 'Voice stream cancelled' };
    if (outcome.action !== 'transcribed')
      return {
        error: outcome.action === 'denied' ? outcome.message : outcome.error,
        retryable: true,
      };
    this.deps.push({ streamId: this.id, text: outcome.text, isFinal: true });
    return { text: outcome.text, via: 'batch' };
  }

  get receivedBytes(): number {
    return this.codec ? this.encodedBytes : this.bytes;
  }

  write(pcm: Uint8Array): string | null {
    if (pcm.byteLength % 2 !== 0) return 'Voice chunks must be whole 16-bit samples';
    if (this.bytes + pcm.byteLength > VOICE_MAX_AUDIO_BYTES - 44)
      return 'Audio data exceeds the 10 MB voice input limit';
    this.chunks.push(pcm);
    this.bytes += pcm.byteLength;
    if (this.relayAlive) this.relay?.post({ type: 'audio', pcm });
    return null;
  }

  cancel(): Promise<void> {
    this.cancelled = true;
    this.fallbackAbort.abort();
    const waiter = this.finishedWaiter;
    this.finishedWaiter = null;
    waiter?.({ ok: false, text: '' });
    this.close('client_disconnected');
    this.chunks = [];
    this.bytes = 0;
    return this.stopping
      ? this.stopping.then(
          () => {},
          () => {}
        )
      : Promise.resolve();
  }

  close(reason = 'closed'): void {
    this.codec?.close();
    this.closeRelay(reason);
  }

  private closeRelay(reason = 'closed'): void {
    voiceDiagnostic('voice.stream.close', {
      streamId: this.id,
      clientId: this.deps.clientId,
      reason,
      via: this.via,
      audioBytes: this.bytes,
      receivedChunks: this.receivedChunks,
      receivedBytes: this.inputBytesReceived,
      lastChunkAt: this.lastChunkAt,
      audioDurationMs: (this.bytes / (STREAM_SAMPLE_RATE * 2)) * 1000,
      durationMs: Date.now() - this.startedAt,
    });
    this.relay?.post({
      type: 'close',
      initiator: reason === 'client_disconnected' ? 'client' : 'relay',
    });
    this.relayAlive = false;
    this.retireRelay();
  }
}
