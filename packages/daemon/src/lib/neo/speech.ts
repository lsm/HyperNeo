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
  state: z.enum(['playing', 'played', 'cancelled', 'failed']),
});
type Input =
  | z.infer<typeof Listen>
  | z.infer<typeof NeoSpeechSay>
  | z.infer<typeof Ack>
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
type Entry = { id: string; sessionId: string; clientId: string; text: string; state: SpeechState };
type Listener = { clientId: string; pending: Set<string>; audio: boolean; voice?: string };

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
  private readonly receipts = new Map<string, Entry>();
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
      (target) =>
        this.enqueue(
          'ack',
          target.sessionId,
          { sessionId: target.sessionId, id: target.id, state: 'failed' },
          { source: 'rpc', principal: 'local', clientId: target.clientId }
        ),
      audioBase,
      audioRequest,
      speechPart
    );
    this.unsubscribe =
      hub.onClientDisconnect?.((id) => {
        const result = this.serial.then(async () => {
          const sessions = [...this.listeners].filter(([, listener]) => listener.clientId === id);
          await this.disconnect(id);
          for (const [sessionId] of sessions) await this.notifyListening(sessionId, true);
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
      ? listeningInput(loaded, this.listeners.has(sessionId), !this.handOffMode?.(sessionId))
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
      !this.listeners.has(sessionId) ||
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

  isListening(sessionId: string): boolean {
    return this.listeners.has(sessionId);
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
      listening: this.listeners.has(sessionId) ? ('yes' as const) : ('no' as const),
      spokenDelivered: receipt?.ok === true && receipt.created === true,
    };
  }

  private async notifyListening(sessionId: string, before: boolean): Promise<void> {
    const listening = this.listeners.has(sessionId);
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
        const before = this.listeners.has(sessionId);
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
    const old = this.receipts.get(input.id);
    if (input.action === 'reserve' && old)
      return old.text === input.text && old.sessionId === input.sessionId
        ? { ok: true, id: old.id, state: old.state, created: false }
        : { ok: false, reason: 'speech_receipt_mismatch' };
    if (
      input.action === 'ack' &&
      (!old || old.clientId !== input.clientId || old.sessionId !== input.sessionId)
    )
      return { ok: false, reason: 'speech_receipt_mismatch' };
    if (old && old.state !== 'queued' && old.state !== 'playing')
      return { ok: true, id: old.id, state: old.state };
    const row: Entry = {
      id: input.id,
      sessionId: input.sessionId,
      clientId: input.clientId,
      text: old?.text ?? input.text,
      state: input.state,
    };
    await this.write(recordOperationRefusal, {
      refusal: { operation: 'neo.speech', reason: JSON.stringify(row), accepted: true },
      sessionId: input.sessionId,
      at: Date.now(),
    });
    this.receipts.set(row.id, row);
    voiceDiagnostic('voice.speech.receipt', {
      sessionId: row.sessionId,
      speechId: row.id,
      clientId: row.clientId,
      state: row.state,
      atMs: Date.now(),
    });
    if (row.state !== 'queued' && row.state !== 'playing') this.audio.cancel(row.id);
    if (this.receipts.size > 1024) {
      const terminal = [...this.receipts.values()].find(
        (item) => !['queued', 'playing'].includes(item.state)
      );
      if (terminal) this.receipts.delete(terminal.id);
    }
    return { ok: true, id: row.id, state: row.state, created: input.action === 'reserve' };
  }

  private async disconnect(clientId: string, sessionId?: string): Promise<void> {
    for (const [session, listener] of this.listeners)
      if (listener.clientId === clientId && (!sessionId || session === sessionId))
        this.listeners.delete(session);
    for (const row of [...this.receipts.values()])
      if (
        row.clientId === clientId &&
        (!sessionId || row.sessionId === sessionId) &&
        (row.state === 'queued' || row.state === 'playing')
      )
        await this.record({ ...row, action: 'ack', state: 'cancelled' });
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
      for (const [previousSession, prior] of this.listeners) {
        if (!input.enabled && (previousSession !== sessionId || prior.clientId !== clientId))
          continue;
        this.send(prior.clientId, {
          type: 'stop',
          sessionId: previousSession,
          ...(prior.clientId !== clientId && { reason: 'listener_replaced' as const }),
        });
        await this.disconnect(prior.clientId, previousSession);
        if (previousSession !== sessionId) await this.notifyListening(previousSession, true);
      }
      if (input.enabled && this.hub.getRouter()?.getClientById(clientId))
        this.listeners.set(sessionId, {
          clientId,
          pending: new Set(),
          audio: input.audio ?? false,
          voice: input.voice,
        });
      return { ok: true };
    }
    if (action === 'ack' && 'state' in input) {
      const result = await this.record({
        action: 'ack',
        sessionId,
        clientId,
        id: input.id,
        text: '',
        state: input.state,
      });
      if (result.ok && input.state !== 'playing')
        this.listeners.get(sessionId)?.pending.delete(input.id);
      return result;
    }
    if (action === 'preview' && 'requestId' in input) {
      const target = this.listeners.get(sessionId);
      if (target?.clientId !== clientId) return { ok: false, reason: 'voice_replies_off' };
      input = {
        requestId: input.requestId,
        text: ['ryan', 'aiden'].includes(target.voice ?? '')
          ? 'Hello. This is Neo speaking.'
          : '你好，这是 Neo 的语音试听。',
      };
    }
    if (!('text' in input)) return { ok: false, reason: 'invalid_speech' };
    const target = this.listeners.get(sessionId);
    if (!target) return { ok: false, reason: 'voice_replies_off' };
    const id = neoDerivedId(`speech:${sessionId}:${input.requestId}`);
    if (!this.receipts.has(id) && target.pending.size >= 4)
      return { ok: false, reason: 'speech_queue_full' };
    const saved = await this.record({
      action: 'reserve',
      id,
      sessionId,
      clientId: target.clientId,
      text: input.text,
      state: 'queued',
    });
    if (!saved.ok || !saved.created) return saved;
    target.pending.add(id);
    if (
      this.listeners.get(sessionId) === target &&
      this.send(target.clientId, {
        type: 'say',
        id,
        sessionId,
        text: input.text,
        ...(target.audio ? { format: 'pcm16', sampleRate: 24000 } : {}),
      })
    ) {
      if (target.audio)
        this.audio.start(
          { id, sessionId, clientId: target.clientId, text: input.text },
          target.voice
        );
      return saved;
    }
    target.pending.delete(id);
    await this.record({
      action: 'ack',
      id,
      sessionId,
      clientId: target.clientId,
      text: '',
      state: 'failed',
    });
    return { ok: false, reason: 'speech_client_disconnected' };
  }
}
