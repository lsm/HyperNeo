import type { BeforeVoiceDispatch } from './transcribe-fetch.ts';
import { createHash } from 'node:crypto';
import { VOICE_MAX_AUDIO_BYTES } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { VoiceRecordingRepository } from '../../storage/repositories/voice-recording-repository.ts';
import type { VoiceTranscribeOutcome } from './transcribe-pipeline.ts';

type Recording = { owner: string; id: string; hash: string };
type Submit = (beforeDispatch: BeforeVoiceDispatch) => Promise<VoiceTranscribeOutcome>;
type Request = { recordingId?: string; audioBase64: string; mimeType: string };
type Saved = { hash: string; outcome: VoiceTranscribeOutcome | null; dispatched: boolean } | null;
type Sent = { outcome: VoiceTranscribeOutcome; claimed: boolean; dispatched: boolean };

export class VoiceRecordingTranscription {
  private readonly active = new Map<
    string,
    { hash: string; promise: Promise<VoiceTranscribeOutcome> }
  >();

  constructor(private readonly repository: VoiceRecordingRepository) {}

  run(recording: Recording, submit: Submit): Promise<VoiceTranscribeOutcome> {
    const key = JSON.stringify([recording.owner, recording.id]);
    const running = this.active.get(key);
    if (running)
      return running.hash === recording.hash ? running.promise : Promise.resolve(differentAudio());
    const pending = sendRecording(this.repository, recording, submit).finally(() =>
      this.active.delete(key)
    );
    this.active.set(key, { hash: recording.hash, promise: pending });
    return pending;
  }
}

/**
 * What a request does with its recording's saved row. Only a transcript is final:
 * a saved failure delivered no text, so the audio is sent again.
 */
export function decideRecording(
  saved: Saved,
  recording: Pick<Recording, 'hash'>
): { value: 'reserve' | 'send' } | { reason: VoiceTranscribeOutcome } {
  if (!saved) return { value: 'reserve' };
  if (saved.hash !== recording.hash) return { reason: differentAudio() };
  if (saved.outcome?.action === 'transcribed') return { reason: saved.outcome };
  if (saved.dispatched && !saved.outcome)
    return {
      reason: {
        action: 'failed',
        error:
          'Recording submission is unconfirmed after interruption; it will not be submitted again automatically',
      },
    };
  return { value: 'send' };
}

/** Whether saving this outcome releases the dispatch claim: anything but a transcript does. */
export function settleRecording(sent: Sent): boolean {
  return sent.claimed && sent.outcome.action !== 'transcribed';
}

async function reserveRecording(
  action: 'reserve' | 'send',
  repository: VoiceRecordingRepository,
  recording: Recording,
  submit: Submit
): Promise<{ value: 'send' } | { reason: VoiceTranscribeOutcome }> {
  if (
    action === 'send' ||
    (await repository.reserveAsync(recording.owner, recording.id, recording.hash))
  )
    return { value: 'send' };
  // Another request created the row first; decide again from what it saved.
  return { reason: await sendRecording(repository, recording, submit) };
}

async function dispatchRecording(
  repository: VoiceRecordingRepository,
  recording: Recording,
  submit: Submit
): Promise<Sent> {
  const { owner, id } = recording;
  let claimed = false;
  let dispatched = false;
  const beforeDispatch = async () => {
    if (claimed) return;
    if (!(await repository.markDispatchedAsync(owner, id)))
      throw new Error('Recording submission is already dispatched; retry for its saved result');
    claimed = true;
    return () => {
      dispatched = true;
    };
  };
  const outcome = await Promise.resolve()
    .then(() => submit(beforeDispatch))
    .catch(
      (error: unknown): VoiceTranscribeOutcome => ({
        action: 'failed',
        error: error instanceof Error ? error.message : 'Voice transcription failed',
      })
    );
  return { outcome, claimed, dispatched };
}

async function saveRecording(
  repository: VoiceRecordingRepository,
  recording: Recording,
  sent: Sent,
  release: boolean
): Promise<VoiceTranscribeOutcome> {
  await repository.finishAsync(
    recording.owner,
    recording.id,
    sent.outcome,
    sent.dispatched,
    release
  );
  return sent.outcome;
}

const sendRecording = (superpipe({})('voice-recording-send') as PipelineAPI)
  .input(['repository', 'recording', 'submit'])
  .pipe(
    (repository: VoiceRecordingRepository, recording: Recording) =>
      repository.getAsync(recording.owner, recording.id),
    ['repository', 'recording'],
    'saved'
  )
  .pipe(decideRecording, ['saved', 'recording'], 'result:outcome')
  .pipe(reserveRecording, ['outcome', 'repository', 'recording', 'submit'], 'result:outcome')
  .pipe(dispatchRecording, ['repository', 'recording', 'submit'], 'sent')
  .pipe(settleRecording, 'sent', 'release')
  .pipe(saveRecording, ['repository', 'recording', 'sent', 'release'], 'outcome')
  .endAsync('outcome') as (
  repository: VoiceRecordingRepository,
  recording: Recording,
  submit: Submit
) => Promise<VoiceTranscribeOutcome>;

function differentAudio(): VoiceTranscribeOutcome {
  return {
    action: 'denied',
    message:
      'recordingId already belongs to different audio; keep the original recording id for identical retries only',
  };
}

function prepareRecording(
  data: Request,
  owner: string,
  service: VoiceRecordingTranscription | undefined
): { value: { recording: Recording; service: VoiceRecordingTranscription } } | { reason: string } {
  if (!service) return { reason: 'Recording retry storage is unavailable' };
  if (
    typeof data.recordingId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.recordingId)
  )
    return { reason: 'recordingId must be a UUID retained across retries' };
  if (
    data.mimeType !== 'audio/wav' ||
    typeof data.audioBase64 !== 'string' ||
    !data.audioBase64 ||
    data.audioBase64.length > Math.ceil(VOICE_MAX_AUDIO_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data.audioBase64) ||
    data.audioBase64.length % 4 !== 0
  )
    return { reason: 'Voice recording requires valid base64 audio/wav within the 10 MB limit' };
  const hash = createHash('sha256').update(Buffer.from(data.audioBase64, 'base64')).digest('hex');
  return { value: { recording: { owner, id: data.recordingId.toLowerCase(), hash }, service } };
}

const recordedVoice = (superpipe({})('voice-recording-transcribe') as PipelineAPI)
  .input(['data', 'owner', 'service', 'submit'])
  .pipe(prepareRecording, ['data', 'owner', 'service'], 'result:outcome')
  .pipe(
    (prepared: { recording: Recording; service: VoiceRecordingTranscription }, submit: Submit) =>
      prepared.service.run(prepared.recording, submit),
    ['outcome', 'submit'],
    'outcome'
  )
  .endAsync('outcome') as (
  data: Request,
  owner: string,
  service: VoiceRecordingTranscription | undefined,
  submit: Submit
) => Promise<VoiceTranscribeOutcome | string>;

export async function runRecordedVoice(
  data: Request,
  owner: string,
  service: VoiceRecordingTranscription | undefined,
  submit: Submit
): Promise<VoiceTranscribeOutcome> {
  const result = await recordedVoice(data, owner, service, submit);
  return typeof result === 'string' ? { action: 'denied', message: result } : result;
}
