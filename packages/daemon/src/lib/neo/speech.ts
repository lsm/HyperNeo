import { createEventMessage, type MessageHub } from '@hyperneo/shared';
import { NEO_QUICK_ACK, NEO_QUICK_ACK_LISTENING, neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI, type SuperPipeFactory } from 'superpipe';
import { z } from 'zod';
import type { RunDbOp } from '../../storage/db-gateway/db-op.ts';
import { recordOperationRefusal } from '../../storage/repositories/operation-refusal-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { Logger } from '../logger.ts';
import type { DeliveryLoadResult } from '../agent/message-delivery.ts';
import { voiceDiagnostic } from '../voice/diagnostics.ts';
import { NeoSpeechAudio, type SpeechPart } from './speech-audio.ts';
import { neoDerivedId } from './derived-id.ts';
import type { ClientEventData } from '../operations/client-event-schemas.ts';
import { isSDKResultSuccess, type SDKMessage } from '@hyperneo/shared/sdk';

import { restartReservation } from '../system/restart-reservation.ts';

const Result = z.object({
  ok: z.boolean(),
  id: z.string().optional(),
  state: z.enum(['queued', 'playing', 'played', 'cancelled', 'failed']).optional(),
  created: z.boolean().optional(),
  reason: z.string().optional(),
  retryable: z.boolean().optional(),
  guidance: z.string().optional(),
});
const Listen = z.object({
  sessionId: z.string().min(1).max(160),
  enabled: z.boolean(),
  lastAppliedPublicationSeq: z.number().int().nonnegative().optional(),
  audio: z.boolean().optional(),
  voice: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,80}$/)
    .optional(),
});
const Preview = z.object({ sessionId: z.string().min(1).max(160), requestId: z.uuid() });
export const NeoSpeechSay = z.object({
  requestId: z.string().min(1).max(160),
  text: z.string().trim().min(1).max(500),
});
const Ack = z.object({
  sessionId: z.string().min(1).max(160),
  id: z.uuid(),
  state: z.enum(['audio_end', 'playing', 'played', 'cancelled', 'failed']),
  lastAppliedPublicationSeq: z.number().int().nonnegative().optional(),
});
type Input =
  | z.infer<typeof Listen>
  | z.infer<typeof NeoSpeechSay>
  | (z.infer<typeof Ack> & { interrupted?: boolean })
  | z.infer<typeof Preview>;
type SpeechState = 'queued' | 'playing' | 'played' | 'cancelled' | 'failed';
type SpeechReceipt = {
  ok: boolean;
  id?: string;
  state?: SpeechState;
  created?: boolean;
  reason?: string;
  retryable?: boolean;
  guidance?: string;
};
type Entry = {
  id: string;
  sessionId: string;
  clientId: string;
  text: string;
  state: SpeechState;
  endedAt?: number;
  deviceId?: string;
  replayUntil?: number;
  interrupted?: boolean;
};
type Listener = {
  sessionId: string;
  clientId: string;
  deviceId?: string;
  pending: Set<string>;
  audio: boolean;
  voice?: string;
};

function interruptedReply(
  history: ReadonlyMap<string, Map<string, Entry>>,
  listener: Listener,
  now: number
) {
  if (!listener.deviceId) return;
  for (const deliveries of [...history.values()].reverse()) {
    const matches = [...deliveries.values()].filter(
      (entry) => entry.deviceId === listener.deviceId && entry.sessionId === listener.sessionId
    );
    if (!matches.length) continue;
    if (
      deliveries.has(listener.clientId) ||
      !matches.every((entry) => entry.interrupted && (entry.replayUntil ?? 0) > now)
    )
      return;
    return matches[0];
  }
}

function sharedVoice(listeners: readonly Listener[]): string | undefined {
  return listeners.map((listener) => listener.voice).sort()[0];
}

function spokenReply(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentences =
    plain
      .match(/[^.!?。！？]+(?:[.!?。！？]+|$)/g)
      ?.slice(0, 3)
      .join('')
      .trim() ?? '';
  const characters = Array.from(sentences);
  return characters.length > 240 ? characters.slice(0, 239).join('') + '…' : sentences;
}

function neoHumanInputNote(listening: boolean): string {
  return listening ? NEO_QUICK_ACK_LISTENING : NEO_QUICK_ACK;
}

const listeningInput = (superpipe({})('neo.input.listening') as PipelineAPI)
  .input(['loaded', 'listening', 'acknowledge'])
  .pipe(
    (loaded: DeliveryLoadResult, listening: boolean, acknowledge: boolean) =>
      `[listening: ${listening ? 'yes' : 'no'}]${
        acknowledge && loaded.inputKind === 'human' ? `\n${neoHumanInputNote(listening)}` : ''
      }`,
    ['loaded', 'listening', 'acknowledge'],
    'fact'
  )
  .pipe(
    (loaded: DeliveryLoadResult, fact: string): DeliveryLoadResult => ({
      ...loaded,
      content:
        typeof loaded.content === 'string'
          ? `${loaded.content}\n\n${fact}`
          : [...loaded.content, { type: 'text', text: fact }],
    }),
    ['loaded', 'fact'],
    'result'
  )
  .end('result') as (
  loaded: DeliveryLoadResult,
  listening: boolean,
  acknowledge: boolean
) => DeliveryLoadResult;

const isSlashCommand = (content: DeliveryLoadResult['content']) => {
  const text =
    typeof content === 'string'
      ? content
      : content.length === 1 && content[0].type === 'text'
        ? content[0].text
        : '';
  return /^\/[a-z][\w:-]*(\s|$)/.test(text.trimStart());
};

export class NeoSpeech {
  private readonly receipts = new Map<string, Map<string, Entry>>();
  private readonly listeners = new Map<string, Listener>();
  readonly operations;
  private readonly audio: NeoSpeechAudio;
  private readonly unsubscribe: () => void;
  private serial: Promise<unknown> = Promise.resolve();
  private dispatching = 0;

  restartBusy(): boolean {
    return (
      this.dispatching > 0 ||
      [...this.listeners.values()].some(
        (listener) =>
          !!this.hub.getRouter()?.getClientById(listener.clientId) &&
          (listener.audio || listener.pending.size > 0)
      )
    );
  }

  constructor(
    private readonly hub: MessageHub,
    private readonly write: RunDbOp,
    private readonly isNeo: (sessionId: string) => boolean,
    audioBase?: string,
    audioRequest?: typeof fetch,
    private readonly onListeningChanged?: (sessionId: string, listening: boolean) => Promise<void>,
    private readonly canReadSession: (sessionId: string) => boolean = isNeo,
    private readonly modeNote?: (sessionId: string) => string | undefined,
    private readonly canSay: (sessionId: string) => boolean = isNeo,
    private readonly speechSession: (sessionId: string) => string = (id) => id,
    private readonly handOffMode?: (sessionId: string) => boolean,
    speechPart?: () => Promise<SpeechPart | undefined>,
    savedVoiceKeys: () => Promise<string[]> = async () => []
  ) {
    this.audio = new NeoSpeechAudio(
      (client, data) => this.send(client, data),
      (target, interrupted) =>
        this.enqueue(
          'ack',
          target.sessionId,
          { sessionId: target.sessionId, id: target.id, state: 'failed', interrupted },
          { source: 'rpc', principal: 'local', clientId: target.clientId }
        ),
      audioBase,
      audioRequest,
      speechPart
    );
    this.unsubscribe =
      hub.onClientDisconnect?.((id) => {
        const result = this.serial.then(async () => {
          const listener = this.listeners.get(id);
          await this.disconnect(id, true);
          if (listener) await this.notifyListening(listener.sessionId, true);
        });
        this.serial = result.catch(() =>
          new Logger('NeoSpeech').warn('Playback disconnect record failed')
        );
      }) ?? (() => {});
    const route = (
      action: 'listen' | 'say' | 'ack' | 'preview',
      pipeline: ReturnType<SuperPipeFactory>
    ) =>
      (pipeline as PipelineAPI)
        .input(['input', 'caller'])
        .pipe(
          (input: Input, caller: OperationCaller) => {
            const sessionId = 'sessionId' in input ? input.sessionId : caller.sessionId;
            const admitted =
              action === 'say'
                ? caller.source === 'mcp' && caller.role === 'neo' && !caller.cloneSessionId
                : caller.source === 'rpc' && caller.principal === 'local' && !!caller.clientId;
            const available =
              sessionId &&
              (action === 'say' ? this.canSay(sessionId) : this.canReadSession(sessionId));
            return admitted && available
              ? { value: sessionId }
              : { reason: { ok: false, reason: 'neo_speech_not_available' } };
          },
          ['input', 'caller'],
          'result:receipt'
        )
        .pipe(
          (sessionId: string, input: Input, caller: OperationCaller) =>
            this.enqueue(
              action,
              action === 'say' ? this.speechSession(sessionId) : sessionId,
              input,
              caller
            ),
          ['receipt', 'input', 'caller'],
          'receipt'
        )
        .pipe(
          (receipt: SpeechReceipt) =>
            action === 'say' &&
            receipt.ok &&
            ['queued', 'playing', 'played'].includes(receipt.state ?? '')
              ? {
                  ...receipt,
                  guidance:
                    'Already sent for speech; no assistant text this turn except a requested transcript/record or required scheduled-wake summary.',
                }
              : receipt,
          'receipt',
          'receipt'
        )
        .endAsync('receipt') as (input: Input, caller: OperationCaller) => Promise<SpeechReceipt>;
    this.operations = [
      defineOperation({
        name: 'voice.testSpeech',
        description: neoToolDescription('voice.testSpeech'),
        inputSchema: z.object({}),
        resultSchema: z.object({ ok: z.boolean(), reason: z.string().optional() }),
        policy: { safetyClass: 'mutate', roles: ['neo'] },
        execute: (superpipe({})('voice.testSpeech') as PipelineAPI)
          .pipe(() => this.audio.test(savedVoiceKeys), undefined, 'result')
          .endAsync('result') as () => ReturnType<NeoSpeechAudio['test']>,
      }),
      defineOperation({
        name: 'neo.speech.listen',
        description: neoToolDescription('neo.speech.listen'),
        inputSchema: Listen,
        resultSchema: Result,
        policy: { safetyClass: 'human_only', caller: 'local_user' },
        execute: route('listen', superpipe({})('neo.speech.listen')),
      }),
      defineOperation({
        name: 'neo.speech.say',
        description: neoToolDescription('neo.speech.say'),
        inputSchema: NeoSpeechSay,
        resultSchema: Result,
        policy: { safetyClass: 'mutate', roles: ['neo'] },
        execute: route('say', superpipe({})('neo.speech.say')),
      }),
      defineOperation({
        name: 'neo.speech.preview',
        description: neoToolDescription('neo.speech.preview'),
        inputSchema: Preview,
        resultSchema: Result,
        policy: { safetyClass: 'human_only', caller: 'local_user' },
        execute: route('preview', superpipe({})('neo.speech.preview')),
      }),
      defineOperation({
        name: 'neo.speech.catalog',
        description: neoToolDescription('neo.speech.catalog'),
        inputSchema: z.object({}),
        resultSchema: z.object({
          ok: z.boolean(),
          catalog: z.unknown().optional(),
          reason: z.string().optional(),
        }),
        policy: { safetyClass: 'human_only', caller: 'local_user' },
        execute: (superpipe({})('neo.speech.catalog') as PipelineAPI)
          .pipe(() => this.audio.catalog(), undefined, 'result')
          .endAsync('result') as () => ReturnType<NeoSpeechAudio['catalog']>,
      }),
      defineOperation({
        name: 'neo.speech.ack',
        description: neoToolDescription('neo.speech.ack'),
        inputSchema: Ack,
        resultSchema: Result,
        policy: { safetyClass: 'human_only', caller: 'local_user' },
        execute: route('ack', superpipe({})('neo.speech.ack')),
      }),
    ];
  }

  prepareInput(sessionId: string, loaded: DeliveryLoadResult): DeliveryLoadResult {
    if (isSlashCommand(loaded.content)) return loaded;
    const input = this.isNeo(sessionId)
      ? listeningInput(loaded, this.isListening(sessionId), !this.handOffMode?.(sessionId))
      : loaded;
    const note = this.modeNote?.(sessionId);
    return note
      ? {
          ...input,
          content:
            typeof input.content === 'string'
              ? `${input.content}\n\n${note}`
              : [...input.content, { type: 'text', text: note }],
        }
      : input;
  }

  async complete(sessionId: string, message: SDKMessage): Promise<void> {
    if (
      !this.isListening(sessionId) ||
      !isSDKResultSuccess(message) ||
      this.isNeo(sessionId) ||
      message.is_error ||
      ('parent_tool_use_id' in message && message.parent_tool_use_id != null)
    )
      return;
    const text = spokenReply(message.result);
    if (text)
      await this.enqueue(
        'say',
        sessionId,
        { requestId: `turn:${message.uuid}`, text },
        { source: 'internal', sessionId }
      );
  }

  spokenReplies(sessionId: string, now: number) {
    return [...this.receipts.values()].flatMap((entries) =>
      [...entries.values()]
        .filter(
          (entry) =>
            entry.sessionId === sessionId &&
            (entry.state === 'playing' || entry.endedAt !== undefined)
        )
        .map((entry) => ({
          text: entry.text,
          endedAgoMs: entry.state === 'playing' ? null : now - (entry.endedAt ?? now),
        }))
    );
  }

  isListening(sessionId: string): boolean {
    return [...this.listeners.values()].some((listener) => listener.sessionId === sessionId);
  }

  async publish(sessionId: string, version: string, text?: string) {
    await this.serial;
    const receipt = text
      ? await this.enqueue(
          'say',
          sessionId,
          { requestId: `publication:${version}`, text },
          { source: 'internal', role: 'neo', sessionId }
        ).catch(() => {
          new Logger('NeoSpeech').warn('Publication speech delivery failed');
          return { ok: false, created: false };
        })
      : undefined;
    return {
      listening: this.isListening(sessionId) ? ('yes' as const) : ('no' as const),
      spokenDelivered: receipt?.ok === true && receipt.created === true,
    };
  }

  private async notifyListening(sessionId: string, before: boolean): Promise<void> {
    const listening = this.isListening(sessionId);
    if (before !== listening && this.isNeo(sessionId))
      await this.onListeningChanged?.(sessionId, listening).catch(() =>
        new Logger('NeoSpeech').warn('Listening state injection failed')
      );
  }

  async dispose(): Promise<void> {
    this.unsubscribe();
    await this.serial;
    await Promise.all([...this.listeners.values()].map((item) => this.disconnect(item.clientId)));
    await this.audio.dispose();
  }

  private enqueue(
    action: string,
    sessionId: string,
    input: Input,
    caller: OperationCaller
  ): Promise<SpeechReceipt> {
    if (action === 'say' && 'requestId' in input)
      voiceDiagnostic('voice.speech.requested', {
        sessionId,
        requestId: input.requestId,
        speechId: neoDerivedId(`speech:${sessionId}:${input.requestId}`),
        atMs: Date.now(),
      });
    const result = this.serial.then(async () => {
      if (
        restartReservation.remaining() &&
        (action === 'say' ||
          action === 'preview' ||
          (action === 'listen' && 'enabled' in input && input.enabled))
      )
        return { ok: false, reason: 'updating', retryable: true };
      this.dispatching++;
      try {
        const before = this.isListening(sessionId);
        const receipt = await this.dispatch(action, sessionId, input, caller);
        if (action === 'listen') await this.notifyListening(sessionId, before);
        return receipt;
      } finally {
        this.dispatching--;
      }
    });
    this.serial = result.catch(() => {});
    return result;
  }

  private send(clientId: string, data: ClientEventData<'neo.speech'>): boolean {
    return (
      this.hub
        .getRouter()
        ?.sendToClient(
          clientId,
          createEventMessage({ method: 'neo.speech', data, sessionId: 'global' })
        ) ?? false
    );
  }

  private async record(input: Entry & { action: 'reserve' | 'ack' }): Promise<SpeechReceipt> {
    const deliveries = this.receipts.get(input.id) ?? new Map<string, Entry>();
    const old = deliveries.get(input.clientId);
    if (input.action === 'ack' && (!old || old.sessionId !== input.sessionId))
      return { ok: false, reason: 'speech_receipt_mismatch' };
    if (old && old.state !== 'queued' && old.state !== 'playing')
      return { ok: true, id: old.id, state: old.state };
    const row: Entry = {
      id: input.id,
      sessionId: input.sessionId,
      clientId: input.clientId,
      text: old?.text ?? input.text,
      state: input.state,
      deviceId: old?.deviceId ?? input.deviceId,
      replayUntil: old?.replayUntil ?? input.replayUntil,
      interrupted: input.interrupted,
      ...(old?.state === 'playing' && input.state !== 'playing' ? { endedAt: Date.now() } : {}),
    };
    await this.write(recordOperationRefusal, {
      refusal: { operation: 'neo.speech', reason: JSON.stringify(row), accepted: true },
      sessionId: input.sessionId,
      at: Date.now(),
    });
    deliveries.set(row.clientId, row);
    this.receipts.set(row.id, deliveries);
    voiceDiagnostic('voice.speech.receipt', {
      sessionId: row.sessionId,
      speechId: row.id,
      clientId: row.clientId,
      deviceId: row.deviceId,
      state: row.state,
      atMs: Date.now(),
    });
    if (row.state !== 'queued' && row.state !== 'playing') {
      this.listeners.get(row.clientId)?.pending.delete(row.id);
      this.audio.cancelRecipient(row.id, row.clientId);
    }
    if (this.receipts.size > 1024) {
      for (const [id, entries] of this.receipts) {
        if ([...entries.values()].some((entry) => ['queued', 'playing'].includes(entry.state)))
          continue;
        this.receipts.delete(id);
        break;
      }
    }
    return { ok: true, id: row.id, state: row.state, created: input.action === 'reserve' };
  }

  private async disconnect(clientId: string, interrupted = false): Promise<void> {
    const prior = this.listeners.get(clientId);
    if (!prior) return;
    this.listeners.delete(clientId);
    for (const id of prior.pending) {
      const row = this.receipts.get(id)?.get(clientId);
      if (row) await this.record({ ...row, action: 'ack', state: 'cancelled', interrupted });
    }
  }

  private async dispatch(
    action: string,
    sessionId: string,
    input: Input,
    caller: OperationCaller
  ): Promise<SpeechReceipt> {
    if (action === 'say' && caller.source === 'mcp' && !this.canSay(caller.sessionId ?? sessionId))
      return { ok: false, reason: 'neo_speech_not_available' };
    const clientId = caller.clientId ?? '';
    if (action === 'listen' && 'enabled' in input) {
      if (input.enabled && !this.hub.getRouter()?.getClientById(clientId))
        return { ok: false, reason: 'neo_speech_not_available' };
      const prior = this.listeners.get(clientId);
      if (prior && (input.enabled || prior.sessionId === sessionId)) {
        this.send(clientId, { type: 'stop', sessionId: prior.sessionId });
        await this.disconnect(clientId);
        if (prior.sessionId !== sessionId) await this.notifyListening(prior.sessionId, true);
      }
      if (input.enabled && this.hub.getRouter()?.getClientById(clientId)) {
        const listener: Listener = {
          sessionId,
          clientId,
          deviceId: caller.device?.deviceId,
          pending: new Set(),
          audio: input.audio ?? false,
          voice: input.voice,
        };
        this.listeners.set(clientId, listener);
        if (input.lastAppliedPublicationSeq !== undefined)
          voiceDiagnostic('voice.speech.listen', {
            sessionId,
            clientId,
            deviceId: listener.deviceId,
            lastAppliedPublicationSeq: input.lastAppliedPublicationSeq,
            atMs: Date.now(),
          });
        const reply = interruptedReply(this.receipts, listener, Date.now());
        if (reply)
          await this.deliver(reply.id, reply.text, [listener], [], false, reply.replayUntil);
      }
      return { ok: true };
    }
    if (action === 'ack' && 'state' in input) {
      const entry = this.receipts.get(input.id)?.get(clientId);
      if (!entry || entry.sessionId !== sessionId)
        return { ok: false, reason: 'speech_receipt_mismatch' };
      if (input.state === 'audio_end' || input.lastAppliedPublicationSeq !== undefined)
        voiceDiagnostic('voice.speech.client', {
          sessionId,
          clientId,
          deviceId: entry.deviceId,
          speechId: entry.id,
          state: input.state,
          lastAppliedPublicationSeq: input.lastAppliedPublicationSeq,
          atMs: Date.now(),
        });
      if (input.state === 'audio_end') return { ok: true, id: entry.id, state: entry.state };
      return this.record({
        action: 'ack',
        sessionId,
        clientId,
        id: input.id,
        text: '',
        state: input.state,
        interrupted: input.interrupted,
      });
    }
    if (action === 'preview' && 'requestId' in input) {
      const target = this.listeners.get(clientId);
      if (target?.sessionId !== sessionId) return { ok: false, reason: 'voice_replies_off' };
      input = {
        requestId: input.requestId,
        text: ['ryan', 'aiden'].includes(target.voice ?? '')
          ? 'Hello. This is Neo speaking.'
          : '你好，这是 Neo 的语音试听。',
      };
    }
    if (!('text' in input)) return { ok: false, reason: 'invalid_speech' };
    const targets = [...this.listeners.values()].filter(
      (target) =>
        target.sessionId === sessionId && (action !== 'preview' || target.clientId === clientId)
    );
    if (!targets.length) return { ok: false, reason: 'voice_replies_off' };
    const id = neoDerivedId(`speech:${sessionId}:${input.requestId}`);
    const existing = this.receipts.get(id);
    if (existing) {
      const entries = [...existing.values()];
      const row =
        entries.find((item) => item.state === 'played') ??
        entries.find((item) => item.state === 'playing' || item.state === 'queued') ??
        entries[0];
      return row.text === input.text && row.sessionId === sessionId
        ? { ok: true, id, state: row.state, created: false }
        : { ok: false, reason: 'speech_receipt_mismatch' };
    }
    const { available = [], skipped = [] } = Object.groupBy(targets, (target) =>
      target.pending.size < 4 ? 'available' : 'skipped'
    );
    if (!available.length) return { ok: false, reason: 'speech_queue_full' };
    return this.deliver(id, input.text, available, skipped, action === 'say');
  }

  private async deliver(
    id: string,
    text: string,
    available: Listener[],
    skipped: Listener[],
    replayable: boolean,
    retryDeadline?: number
  ): Promise<SpeechReceipt> {
    const sessionId = available[0].sessionId;
    const audio: Listener[] = [];
    let delivered = false;
    try {
      for (const target of available) {
        const entry = {
          id,
          sessionId,
          clientId: target.clientId,
          text,
          deviceId: target.deviceId,
          replayUntil: replayable ? Date.now() + 120_000 : undefined,
        };
        await this.record({ ...entry, action: 'reserve', state: 'queued' });
        target.pending.add(id);
        if (
          !this.send(target.clientId, {
            type: 'say',
            id,
            sessionId,
            text,
            ...(target.audio ? { format: 'pcm16', sampleRate: 24000 } : {}),
          })
        ) {
          await this.record({
            ...entry,
            action: 'ack',
            state: 'failed',
            interrupted: true,
            replayUntil: entry.replayUntil ?? retryDeadline,
          });
          continue;
        }
        delivered = true;
        if (target.audio) audio.push(target);
      }
      for (const target of skipped)
        await this.record({
          id,
          sessionId,
          clientId: target.clientId,
          text,
          action: 'reserve',
          state: 'failed',
        });
    } finally {
      if (audio.length)
        this.audio.start(
          { id, sessionId, clientId: audio[0].clientId, text },
          sharedVoice(audio),
          audio.map((target) => target.clientId)
        );
    }
    return delivered
      ? { ok: true, id, state: 'queued', created: true }
      : { ok: false, reason: 'speech_client_disconnected' };
  }
}
