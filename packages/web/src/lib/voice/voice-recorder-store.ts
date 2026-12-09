import { signal } from '@preact/signals';
import { generateUUID, VOICE_MAX_AUDIO_BYTES } from '@hyperneo/shared';
import { bytesToBase64, downsampleChunks, encodePcm16, encodeWav } from '../wav.ts';
import { appendVoiceCaptureBlock, deleteVoiceCapture } from './voice-audio-store.ts';

const TARGET_SAMPLE_RATE = 16_000;
const CAPTURE_BLOCK_MS = 250;
const MAX_RECORDING_MS = 240_000;
const CAPTURE_READY_MS = 250;

type RecorderNode = AudioWorkletNode | ScriptProcessorNode;

export interface VoiceRecording {
  audioBase64: string;
  mimeType: 'audio/wav';
  hitDurationLimit?: boolean;
  peakLevel: number;
}

class VoiceRecorderStore {
  readonly isRecording = signal(false);
  readonly isStarting = signal(false);
  readonly durationLimitHit = signal(false);
  readonly recordingSessionId = signal<string | null>(null);
  readonly recordingScopeId = signal<string | null>(null);
  readonly recordingTaskId = signal<string | null>(null);
  readonly recordingOwnerId = signal<string | null>(null);
  readonly recordingStartedAt = signal<number | null>(null);
  readonly recordingCursor = signal<{ start: number; end: number } | null>(null);

  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: RecorderNode | null = null;
  private analyser: AnalyserNode | null = null;
  private frames: Float32Array[] = [];
  private flushBlock: () => void = () => {};
  private blockListener: ((pcm: Uint8Array) => void) | null = null;
  private captureId: string | null = null;
  private smoothedLevel = 0;
  private starting = false;
  private stopping = false;
  private stoppedByLimit = false;
  private trackEnded = false;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private teardownPromise: Promise<void> | null = null;
  private startGeneration = 0;

  readonly start = async (
    ownerId: string,
    ownerSessionId: string,
    cursor?: { start: number; end: number } | null,
    ownerScopeId?: string | null,
    ownerTaskId?: string | null
  ): Promise<void> => {
    if (this.stopping && this.recordingOwnerId.value === ownerId) await this.teardown();
    if (this.isRecording.value || this.starting || this.stopping)
      throw new Error('Voice recorder is busy');
    if (this.stoppedByLimit && this.recordingOwnerId.value !== null) {
      throw new Error('Voice recorder is busy');
    }
    this.starting = true;
    this.isStarting.value = true;
    this.stoppedByLimit = false;
    this.trackEnded = false;
    this.durationLimitHit.value = false;
    this.recordingOwnerId.value = ownerId;
    this.recordingSessionId.value = ownerSessionId;
    this.recordingScopeId.value = ownerScopeId ?? null;
    this.recordingTaskId.value = ownerTaskId ?? null;
    this.recordingCursor.value = cursor ?? null;
    const generation = ++this.startGeneration;
    this.frames = [];
    this.flushBlock = () => {};
    const discarded = () => this.startGeneration !== generation;
    const teardownDiscarded = async (
      context: AudioContext | null,
      stream: MediaStream | null,
      source: MediaStreamAudioSourceNode | null
    ) => {
      if (context && this.context === context) {
        await this.teardown();
        return;
      }
      try {
        source?.disconnect();
      } catch {}
      try {
        stream?.getTracks().forEach((track) => track.stop());
      } catch {}
      try {
        await context?.close();
      } catch {}
    };

    try {
      await this.teardown();
      if (discarded()) return;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          sampleRate: TARGET_SAMPLE_RATE,
        },
      });
      if (discarded()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;

      const AudioContextCtor = window.AudioContext ?? window.webkitAudioContext;
      const context = new AudioContextCtor({ sampleRate: TARGET_SAMPLE_RATE });
      this.context = context;
      if (context.state === 'suspended') {
        await context.resume();
      }
      if (discarded()) {
        await teardownDiscarded(context, stream, null);
        return;
      }

      const source = context.createMediaStreamSource(stream);
      this.source = source;

      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.6;
      this.analyser = analyser;
      this.smoothedLevel = 0;

      const frames: Float32Array[] = [];
      const captureId = generateUUID();
      const blockSamples = Math.ceil((CAPTURE_BLOCK_MS / 1000) * context.sampleRate);
      let block: Float32Array[] = [];
      let blockLength = 0;
      const flushBlock = () => {
        if (!blockLength) return;
        const mono = downsampleChunks(block, blockLength, context.sampleRate, TARGET_SAMPLE_RATE);
        block = [];
        blockLength = 0;
        const pcm = encodePcm16(mono);
        this.blockListener?.(pcm);
        void appendVoiceCaptureBlock({
          captureId,
          seq: frames.push(mono),
          sessionId: ownerSessionId,
          writtenAt: Date.now(),
          pcm,
        });
      };

      const maxDataSamples = Math.floor(((VOICE_MAX_AUDIO_BYTES - 44) / 2) * 0.92);
      const maxContextSamples = Math.floor(
        maxDataSamples * (context.sampleRate / TARGET_SAMPLE_RATE)
      );
      const tracks = stream.getTracks();
      const readySamples = Math.ceil((CAPTURE_READY_MS / 1000) * context.sampleRate);
      let totalSamples = 0;
      let liveSamples = 0;

      const hitLimit = () => {
        if (this.stoppedByLimit) return;
        this.stoppedByLimit = true;
        this.durationLimitHit.value = true;
        this.isRecording.value = false;
        this.isStarting.value = false;
        void this.teardown();
      };

      const collect = (data: Float32Array) => {
        if (discarded() || this.stoppedByLimit) return;
        block.push(data);
        blockLength += data.length;
        if (blockLength >= blockSamples) flushBlock();
        totalSamples += data.length;
        if (this.isStarting.value) {
          liveSamples = tracks.some((track) => track.muted) ? 0 : liveSamples + data.length;
          if (liveSamples >= readySamples) this.isStarting.value = false;
        }
        if (totalSamples >= maxContextSamples) hitLimit();
      };

      let node: RecorderNode;
      try {
        if (!context.audioWorklet) throw new Error('AudioWorklet unavailable');
        const workletUrl = URL.createObjectURL(
          new Blob([audioWorkletSource()], { type: 'application/javascript' })
        );
        try {
          await context.audioWorklet.addModule(workletUrl);
        } finally {
          URL.revokeObjectURL(workletUrl);
        }
        if (discarded()) {
          await teardownDiscarded(context, stream, source);
          return;
        }
        node = new AudioWorkletNode(context, 'hyperneo-voice-recorder');
        node.port.onmessage = (event: MessageEvent<Float32Array>) => collect(event.data);
      } catch {
        if (discarded()) {
          await teardownDiscarded(context, stream, source);
          return;
        }
        node = context.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (event) =>
          collect(new Float32Array(event.inputBuffer.getChannelData(0)));
      }
      this.node = node;

      source.connect(analyser);
      source.connect(node);
      node.connect(context.destination);

      this.frames = frames;
      this.flushBlock = flushBlock;
      this.captureId = captureId;
      this.maxDurationTimer = setTimeout(hitLimit, MAX_RECORDING_MS);
      const onTrackEnded = () => {
        if (this.stoppedByLimit) return;
        this.trackEnded = true;
        hitLimit();
      };
      for (const track of tracks) track.onended = onTrackEnded;
      this.recordingStartedAt.value = Date.now();
      this.isRecording.value = true;
      if (tracks.some((track) => track.readyState === 'ended')) onTrackEnded();
    } catch (error) {
      if (this.startGeneration !== generation) return;
      await this.teardown();
      throw error;
    } finally {
      if (this.startGeneration === generation) {
        this.starting = false;
        if (!this.isRecording.value) this.isStarting.value = false;
      }
    }
  };

  readonly getLevel = (): number => {
    const analyser = this.analyser;
    if (!analyser) return 0;
    const buf = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / buf.length);
    const target = Math.min(1, Math.sqrt(rms) * 2.2);
    this.smoothedLevel += (target - this.smoothedLevel) * 0.35;
    return this.smoothedLevel;
  };

  readonly stop = async (): Promise<VoiceRecording> => {
    if (!this.isRecording.value && !this.stoppedByLimit)
      throw new Error('Voice recorder is not recording');
    const hitDurationLimit = this.stoppedByLimit && !this.trackEnded;
    this.durationLimitHit.value = false;
    this.isRecording.value = false;
    this.isStarting.value = false;
    this.stopping = true;
    this.flushBlock();
    const frames = this.frames;
    const captureId = this.captureId;
    try {
      await this.teardown();
      this.recordingOwnerId.value = null;
      this.recordingSessionId.value = null;
      this.recordingScopeId.value = null;
      this.recordingTaskId.value = null;
      this.stoppedByLimit = false;
    } finally {
      this.stopping = false;
    }

    const totalSamples = frames.reduce((total, frame) => total + frame.length, 0);
    const mono = downsampleChunks(frames, totalSamples, TARGET_SAMPLE_RATE, TARGET_SAMPLE_RATE);
    this.forgetCapture(captureId);
    let peakLevel = 0;
    for (let i = 0; i < mono.length; i++) {
      const a = Math.abs(mono[i]);
      if (a > peakLevel) peakLevel = a;
    }
    const wav = encodeWav({ sampleRate: TARGET_SAMPLE_RATE, samples: mono });
    return { audioBase64: bytesToBase64(wav), mimeType: 'audio/wav', hitDurationLimit, peakLevel };
  };

  readonly cancel = async (): Promise<void> => {
    this.startGeneration += 1;
    this.starting = false;
    this.isStarting.value = false;
    this.forgetCapture(this.captureId);
    this.stoppedByLimit = false;
    this.durationLimitHit.value = false;
    this.isRecording.value = false;
    this.recordingOwnerId.value = null;
    this.recordingSessionId.value = null;
    this.recordingScopeId.value = null;
    this.recordingTaskId.value = null;
    this.recordingStartedAt.value = null;
    await this.teardown();
  };

  readonly orphan = (ownerId: string): void => {
    if (this.recordingOwnerId.value !== ownerId) return;
    this.recordingOwnerId.value = null;
  };

  readonly adopt = (ownerId: string, ownerSessionId: string): boolean => {
    if (this.recordingSessionId.value !== ownerSessionId) return false;
    if (this.recordingOwnerId.value !== null) return false;
    this.recordingOwnerId.value = ownerId;
    return true;
  };

  private forgetCapture(captureId: string | null): void {
    if (captureId === this.captureId) {
      this.frames = [];
      this.flushBlock = () => {};
      this.captureId = null;
    }
    if (captureId) void deleteVoiceCapture(captureId);
  }

  readonly liveCaptureId = (): string | null => this.captureId;

  readonly onBlocks = (listener: (pcm: Uint8Array) => void): boolean => {
    if (this.blockListener) return false;
    this.blockListener = listener;
    return true;
  };

  readonly offBlocks = (listener: (pcm: Uint8Array) => void): void => {
    if (this.blockListener === listener) this.blockListener = null;
  };

  private readonly teardown = (): Promise<void> => {
    if (!this.teardownPromise) {
      const p = (async () => {
        try {
          if (this.maxDurationTimer) {
            clearTimeout(this.maxDurationTimer);
            this.maxDurationTimer = null;
          }
          if (this.node) {
            if ('port' in this.node) this.node.port.onmessage = null;
            else this.node.onaudioprocess = null;
          }
          this.source?.disconnect();
          this.node?.disconnect();
          this.stream?.getTracks().forEach((track) => {
            track.onended = null;
            track.stop();
          });
          await this.context?.close();
        } catch {}
        this.source = null;
        this.node = null;
        this.analyser = null;
        this.stream = null;
        this.context = null;
      })();
      this.teardownPromise = p;
      void p.finally(() => {
        if (this.teardownPromise === p) this.teardownPromise = null;
      });
    }
    return this.teardownPromise;
  };
}

declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
  }
}

function audioWorkletSource(): string {
  return `
class HyperNeoVoiceRecorder extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0]) this.port.postMessage(new Float32Array(input[0]));
    return true;
  }
}
registerProcessor('hyperneo-voice-recorder', HyperNeoVoiceRecorder);
`;
}

export const voiceRecorderStore = new VoiceRecorderStore();

export function isVoiceRecordingSupported(): boolean {
  return window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
}
