import { getDeliveryConfig } from '../../lib/config-file.ts';
import { NEO_FRONT_INFERENCE } from '../../lib/job-queue-constants.ts';
import { neoConversationAskPageReads } from './neo-conversation-ask-page-db.ts';
import { NeoFrontInputRepository } from './neo-front-input-worker.ts';
import { SettingsRepository } from './settings-repository.ts';
import type { NeoPreviewReference } from '@hyperneo/shared/types/neo-preview-context';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { sdkNeoIntake } from './sdk-message-transactions.ts';
import type {
  NeoConversationAsk,
  NeoConversationAskAppendResult,
  NeoConversationAskInput,
} from '@hyperneo/shared/types/neo-conversation-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import type { NeoReplyTo } from '@hyperneo/shared/types/neo-ask';
import { admitNeoConversationAsk } from '../../lib/neo/conversation-ask.ts';
import {
  ensurePromptInTransaction,
  PromptContentConflictError,
  type PromptHold,
} from '../../lib/agent/message-delivery-outbox.ts';
import type { JobQueueRepository } from './job-queue-repository.ts';
import type { SDKMessageRepository } from './sdk-message-repository.ts';
import type { Database } from '../sqlite-compat.ts';
import type { PreparedVideo } from '../../lib/neo/staged-video.ts';
import { sameLiveUtterance } from '../../lib/neo/live-voice-utterance.ts';

const NEO_HUMAN_DELIVERY_PRIORITY = 1;

export type Row = { sequence: number; payloadJson: string; createdAt: string };
export type NeoConversationAskImageRow = {
  requestId?: string;
  index: number;
  width: number | null;
  height: number | null;
  thumbnail: { mediaType: string; data: string } | null;
};
type IntakePrompt = SDKUserMessage & {
  inputKind?: unknown;
  retryOf?: string;
  replyTo?: NeoReplyTo;
  previewContext?: NeoPreviewReference;
  humanContent?: SDKUserMessage['message']['content'];
};
export const columns = 'sequence, payload_json AS payloadJson, created_at AS createdAt';
const page = z.object({
  conversationId: z.uuid(),
  after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  limit: z.number().int().min(1).max(100),
  before: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

export function admitPage(input: unknown) {
  const parsed = page.safeParse(input);
  return parsed.success ? { value: parsed.data } : { reason: null };
}

export function pageRows(
  db: Database,
  table: 'neo_conversation_asks' | 'neo_publications',
  input: z.infer<typeof page>
): Row[] {
  return db
    .prepare(
      input.before === undefined
        ? `SELECT ${columns} FROM ${table}
      WHERE conversation_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`
        : `SELECT * FROM (SELECT ${columns} FROM ${table}
      WHERE conversation_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?) ORDER BY sequence`
    )
    .all(input.conversationId, input.before ?? input.after, input.limit) as Row[];
}

export function decodeNeoConversationAsk(row: Row): NeoConversationAsk {
  const parsed = admitNeoConversationAsk(JSON.parse(row.payloadJson));
  if ('reason' in parsed) throw new Error('Invalid stored Neo conversation ask');
  return { ...parsed.value, sequence: row.sequence, createdAt: row.createdAt };
}

function appendImmutable(
  db: Database,
  input: NeoConversationAskInput,
  payload: string
): NeoConversationAskAppendResult {
  return db.transaction((): NeoConversationAskAppendResult => {
    const inserted = db
      .prepare(`INSERT INTO neo_conversation_asks(conversation_id, request_id, payload_json, created_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(conversation_id, request_id) DO NOTHING RETURNING ${columns}`)
      .get(input.conversationId, input.requestId, payload, new Date().toISOString()) as Row | null;
    const row =
      inserted ??
      (db
        .prepare(`SELECT ${columns} FROM neo_conversation_asks
      WHERE conversation_id = ? AND request_id = ?`)
        .get(input.conversationId, input.requestId) as Row | null);
    if (!row) throw new Error('Neo conversation ask append lost its reservation');
    return row.payloadJson === payload
      ? { accepted: true, created: !!inserted, ask: decodeNeoConversationAsk(row) }
      : { accepted: false, reason: 'ask_conflict' };
  })();
}

const append = (superpipe({})('neo-conversation-ask-append') as PipelineAPI)
  .input(['input', 'db'])
  .pipe(admitNeoConversationAsk, 'input', 'result:ask')
  .pipe(JSON.stringify, 'ask', 'payload')
  .pipe(appendImmutable, ['db', 'ask', 'payload'], 'ask')
  .end('ask') as (input: unknown, db: Database) => NeoConversationAskAppendResult | 'invalid_ask';

const read = (superpipe({})('neo-conversation-ask-page') as PipelineAPI)
  .input(['input', 'db'])
  .pipe(admitPage, 'input', 'result:asks')
  .pipe(
    (db: Database, input: z.infer<typeof page>) =>
      pageRows(db, 'neo_conversation_asks', input).map(decodeNeoConversationAsk),
    ['db', 'asks'],
    'asks'
  )
  .end('asks') as (input: unknown, db: Database) => NeoConversationAsk[] | null;

export function prepareNeoIntakeAsk(conversationId: string, message: IntakePrompt) {
  if (message.type !== 'user' || message.inputKind !== 'human')
    return { reason: { accepted: false as const, reason: 'invalid_ask' as const } };
  const admitted = admitNeoConversationAsk({
    conversationId,
    requestId: message.uuid,
    askOrigin: { sessionId: message.session_id, messageId: message.uuid },
    content: message.humanContent ?? message.message.content,
    ...(message.replyTo ? { replyTo: message.replyTo } : {}),
    ...(message.retryOf ? { retryOf: message.retryOf } : {}),
    ...(message.previewContext ? { previewContext: message.previewContext } : {}),
  });
  return 'value' in admitted
    ? admitted
    : { reason: { accepted: false as const, reason: 'invalid_ask' as const } };
}

export function persistNeoIntakeTransaction(
  ask: NeoConversationAskInput,
  message: IntakePrompt,
  hold: PromptHold,
  db: Database,
  ledger: NeoConversationAskRepository,
  sdkMessageRepo: SDKMessageRepository,
  jobQueue: JobQueueRepository,
  maxRetries: number,
  deferPostSaveSideEffects: (effect: () => void) => void,
  liveVoice = false
): NeoConversationAskAppendResult {
  return db.transaction(() => {
    const previous =
      liveVoice && !ledger.find(ask.conversationId, ask.requestId)
        ? ledger.newestFrom(ask.conversationId, ask.askOrigin.sessionId)
        : null;
    if (
      previous &&
      sameLiveUtterance(ask.content, {
        content: previous.content,
        ageMs: Date.now() - Date.parse(previous.createdAt),
      })
    )
      return { accepted: true as const, created: false, ask: previous };
    const stored = ledger.append(ask);
    if (!stored.accepted) return stored;
    if (
      !stored.created &&
      sdkMessageRepo.getDeliveryMessageIdsByUuids(ask.askOrigin.sessionId, [ask.requestId])
        .length === 0
    )
      return { ...stored, created: false };
    if (stored.created) {
      const eligible = new SettingsRepository(db).getGlobalSettings().neo?.front?.enabled === true;
      new NeoFrontInputRepository(db).accept(ask.conversationId, ask.requestId, eligible);
      if (eligible)
        jobQueue.enqueue({
          queue: NEO_FRONT_INFERENCE,
          payload: {
            conversationId: ask.conversationId,
            messageId: ask.requestId,
          },
        });
    }
    if (new NeoFrontInputRepository(db).get(ask.conversationId, ask.requestId)?.eligible)
      return stored;
    const prompt = ensurePromptInTransaction({
      maxRetries,
      db,
      sdkMessageRepo,
      jobQueue,
      sessionId: ask.askOrigin.sessionId,
      message,
      hold,
      delivery: { origin: 'chat', priority: NEO_HUMAN_DELIVERY_PRIORITY },
      deferPostSaveSideEffects,
    });
    return { ...stored, created: prompt.created };
  })();
}

function commitNeoIntake(
  ask: NeoConversationAskInput,
  message: IntakePrompt,
  hold: PromptHold,
  db: Database,
  ledger: NeoConversationAskRepository,
  sdkMessageRepo: SDKMessageRepository,
  jobQueue: JobQueueRepository
): NeoConversationAskAppendResult {
  const active = 'inTransaction' in db ? Boolean(db.inTransaction) : db.isTransaction;
  if (active) throw new Error('Public ask intake must own its commit boundary');
  const effects: (() => void)[] = [];
  const receipt = persistNeoIntakeTransaction(
    ask,
    message,
    hold,
    db,
    ledger,
    sdkMessageRepo,
    jobQueue,
    getDeliveryConfig().deliveryPolicy.messageDeliveryMaxRetries,
    (effect) => {
      effects.push(effect);
    }
  );
  for (const publish of effects) {
    try {
      publish();
    } catch {}
  }
  return receipt;
}

const acceptPrompt = (superpipe({})('neo-public-ask-intake') as PipelineAPI)
  .input(['conversationId', 'message', 'hold', 'db', 'ledger', 'sdkMessageRepo', 'jobQueue'])
  .pipe(prepareNeoIntakeAsk, ['conversationId', 'message'], 'result:receipt')
  .pipe(
    commitNeoIntake,
    ['receipt', 'message', 'hold', 'db', 'ledger', 'sdkMessageRepo', 'jobQueue'],
    'receipt'
  )
  .end('receipt') as (
  conversationId: string,
  message: IntakePrompt,
  hold: PromptHold,
  db: Database,
  ledger: NeoConversationAskRepository,
  sdkMessageRepo: SDKMessageRepository,
  jobQueue: JobQueueRepository
) => NeoConversationAskAppendResult;

export class NeoConversationAskRepository {
  constructor(private readonly db: Database) {}

  read<K extends (typeof neoConversationAskReads.methods)[number]>(
    method: K,
    ...args: Parameters<NeoConversationAskRepository[K]>
  ): Promise<ReturnType<NeoConversationAskRepository[K]>> {
    return gatewayFor(this.db).call(neoConversationAskReads, method, ...(args as never)) as Promise<
      ReturnType<NeoConversationAskRepository[K]>
    >;
  }

  append(input: unknown): NeoConversationAskAppendResult {
    const result = append(input, this.db);
    return result === 'invalid_ask' ? { accepted: false, reason: result } : result;
  }

  readPage(
    page: { conversationId: string; after: number; limit: number; before?: number },
    include: { imageRefs: boolean; videos: boolean }
  ) {
    return gatewayFor(this.db).call(neoConversationAskPageReads, 'page', page, include);
  }

  readImage(input: { conversationId: string; imageId: string }) {
    return gatewayFor(this.db).call(neoConversationAskPageReads, 'image', input);
  }

  list(
    conversationId: string,
    after = 0,
    limit = 50,
    before?: number
  ): NeoConversationAsk[] | null {
    return read({ conversationId, after, limit, before }, this.db);
  }

  recordImages(
    conversationId: string,
    requestId: string,
    images: readonly NeoConversationAskImageRow[]
  ): void {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO neo_conversation_ask_images
      (conversation_id, request_id, block_index, width, height, thumbnail_media_type, thumbnail_data)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const image of images)
      insert.run(
        conversationId,
        requestId,
        image.index,
        image.width,
        image.height,
        image.thumbnail?.mediaType ?? null,
        image.thumbnail?.data ?? null
      );
  }

  images(conversationId: string, requestIds: readonly string[]): NeoConversationAskImageRow[] {
    if (!requestIds.length) return [];
    const rows = this.db
      .prepare(`SELECT request_id AS requestId, block_index AS "index", width, height,
        thumbnail_media_type AS mediaType, thumbnail_data AS data
        FROM neo_conversation_ask_images
        WHERE conversation_id = ? AND request_id IN (${requestIds.map(() => '?').join(', ')})`)
      .all(conversationId, ...requestIds) as Array<{
      requestId: string;
      index: number;
      width: number | null;
      height: number | null;
      mediaType: string | null;
      data: string | null;
    }>;
    return rows.map((row) => ({
      requestId: row.requestId,
      index: row.index,
      width: row.width,
      height: row.height,
      thumbnail: row.mediaType && row.data ? { mediaType: row.mediaType, data: row.data } : null,
    }));
  }

  findBySequence(conversationId: string, sequence: number): NeoConversationAsk | null {
    const row = this.db
      .prepare(`SELECT ${columns} FROM neo_conversation_asks
      WHERE conversation_id = ? AND sequence = ?`)
      .get(conversationId, sequence) as Row | null;
    return row ? decodeNeoConversationAsk(row) : null;
  }

  find(conversationId: string, requestId: string): NeoConversationAsk | null {
    const row = this.db
      .prepare(`SELECT ${columns} FROM neo_conversation_asks
      WHERE conversation_id = ? AND request_id = ?`)
      .get(conversationId, requestId) as Row | null;
    return row ? decodeNeoConversationAsk(row) : null;
  }

  newestFrom(conversationId: string, sessionId: string): NeoConversationAsk | null {
    const row = this.db
      .prepare(`SELECT ${columns} FROM neo_conversation_asks
      WHERE conversation_id = ? AND json_extract(payload_json, '$.askOrigin.sessionId') = ?
      ORDER BY sequence DESC LIMIT 1`)
      .get(conversationId, sessionId) as Row | null;
    return row ? decodeNeoConversationAsk(row) : null;
  }

  async acceptPrompt(
    conversationId: string,
    message: IntakePrompt,
    hold: PromptHold,
    _sdkMessageRepo: SDKMessageRepository,
    _jobQueue: JobQueueRepository,
    videos: PreparedVideo[] = [],
    liveVoice = false
  ): Promise<NeoConversationAskAppendResult> {
    const ask = prepareNeoIntakeAsk(conversationId, message);
    if ('reason' in ask) return ask.reason;
    if ('inTransaction' in this.db ? this.db.inTransaction : this.db.isTransaction)
      throw new Error('Public ask intake must own its commit boundary');
    try {
      return await gatewayFor(this.db).run(sdkNeoIntake, {
        maxRetries: getDeliveryConfig().deliveryPolicy.messageDeliveryMaxRetries,
        ask: ask.value,
        message,
        hold,
        videos,
        liveVoice,
      });
    } catch (error) {
      if (error instanceof Error && error.message.endsWith('already exists with different content'))
        return { accepted: false, reason: 'ask_conflict' };
      throw error;
    }
  }

  acceptPromptSync(
    conversationId: string,
    message: IntakePrompt,
    hold: PromptHold,
    sdkMessageRepo: SDKMessageRepository,
    jobQueue: JobQueueRepository
  ): NeoConversationAskAppendResult {
    try {
      return acceptPrompt(conversationId, message, hold, this.db, this, sdkMessageRepo, jobQueue);
    } catch (error) {
      if (error instanceof PromptContentConflictError)
        return { accepted: false, reason: 'ask_conflict' };
      throw error;
    }
  }
}

export const neoConversationAskReads = defineRepositoryOp(
  'neo.conversation.ask',
  'read',
  NeoConversationAskRepository,
  ['find', 'images', 'newestFrom']
);
