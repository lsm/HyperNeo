import { neoToolDescription } from '@hyperneo/prompts';
import { presentNeoCardQuotes } from './card-quote.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { NeoPreviewReferenceSchema } from './preview-context-schema.ts';
import { presentNeoPreviewAsk } from './preview-context.ts';
import type { NeoBinding } from '@hyperneo/shared/types/neo-context';
import type {
  NeoConversationAsk,
  NeoConversationAskPageItem,
} from '@hyperneo/shared/types/neo-conversation-ask';
import { NEO_MESSAGE_STATUSES } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoMessageStatusPresenter } from './message-status.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import type { NeoConversationAskRepository } from '../../storage/repositories/neo-conversation-ask-repository.ts';
import { isLocalUser } from '../operations/caller.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { NeoConversationAskSchema, NeoReplyToSchema } from './conversation-ask.ts';
import type { ImageFailure, ImageInput, ImageResult } from './conversation-page.ts';
import {
  NeoConversationPageInput,
  NeoConversationPageShape,
  isNeoConversationSession,
  neoConversationPageCursorValid,
  requirePublicationConversation,
  requirePublicationReader,
} from './publication-read-operation.ts';

type Page = z.infer<typeof NeoConversationPageInput>;
const AskPageInput = NeoConversationPageShape.extend({
  imageRefs: z.boolean().optional(),
}).refine(neoConversationPageCursorValid);
type AskPage = z.infer<typeof AskPageInput>;
type Result =
  | { ok: false; reason: 'human_only' | 'conversation_not_found' }
  | {
      ok: true;
      conversationId: string;
      items: Array<NeoConversationAsk | NeoConversationAskPageItem>;
      nextAfter: number;
    };

const StoredAsk = z
  .preprocess(
    (value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const { sequence, createdAt, delivery, messageStatus, videoAttachments, ...ask } =
        value as Record<string, unknown>;
      return { sequence, createdAt, delivery, messageStatus, videoAttachments, ask };
    },
    z.object({
      sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      createdAt: z.iso.datetime(),
      messageStatus: z.enum(NEO_MESSAGE_STATUSES).optional(),
      videoAttachments: z.array(NeoPreviewReferenceSchema).optional(),
      delivery: z
        .object({
          state: z.literal('failed'),
          reason: z.string().optional(),
          supersededBy: z.uuid().optional(),
        })
        .strict()
        .optional(),
      ask: NeoConversationAskSchema,
    })
  )
  .transform(({ sequence, createdAt, delivery, messageStatus, videoAttachments, ask }) => ({
    ...ask,
    sequence,
    createdAt,
    ...(delivery ? { delivery } : {}),
    ...(messageStatus ? { messageStatus } : {}),
    ...(videoAttachments ? { videoAttachments } : {}),
  }));

const ImageRefSchema = z
  .object({
    type: z.literal('image_ref'),
    imageId: z.string(),
    mediaType: z.string(),
    bytes: z.number().int().nonnegative(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    thumbnail: z.object({ mediaType: z.string(), data: z.string() }).nullable(),
  })
  .strict();

import { MediaDisplayShape } from './conversation-media.ts';

export const NeoConversationAskPageSchema = z.object({
  conversationId: z.uuid(),
  requestId: z.uuid(),
  askOrigin: z.object({
    sessionId: z.string(),
    messageId: z.uuid(),
    messageDbId: z.string().nullable().optional(),
  }),
  content: z.array(z.union([ImageRefSchema, z.record(z.string(), z.unknown())])),
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  createdAt: z.iso.datetime(),
  replyTo: NeoReplyToSchema.optional(),
  previewContext: NeoPreviewReferenceSchema.optional(),
  videoAttachments: z.array(NeoPreviewReferenceSchema).optional(),
  retryOf: z.uuid().optional(),
  delivery: z
    .object({
      state: z.literal('failed'),
      reason: z.string().optional(),
      supersededBy: z.uuid().optional(),
    })
    .optional(),
  messageStatus: z.enum(NEO_MESSAGE_STATUSES).optional(),
  ...MediaDisplayShape,
});

async function readAskStatus(
  result: Result,
  presentStatus: NeoMessageStatusPresenter,
  database: Database | undefined,
  caller: OperationCaller
): Promise<Result> {
  if (!result.ok) return result;
  const statusItems = await presentStatus(result.items);
  const items = database ? await presentNeoCardQuotes(statusItems, database) : statusItems;
  return {
    ...result,
    items: database
      ? await Promise.all(items.map((ask) => presentNeoPreviewAsk(ask, database, caller)))
      : items,
  };
}

const read = (superpipe({})('neo.conversation.asks.read') as PipelineAPI)
  .input(['request', 'caller', 'repo', 'ledger', 'presentStatus', 'database'])
  .pipe((request: AskPage): Page => request, 'request', 'page')
  .pipe(
    (caller: OperationCaller, repo: NeoRepository) =>
      caller.source === 'mcp' && caller.sessionId
        ? repo.getBindingBySession(caller.sessionId)
        : null,
    ['caller', 'repo'],
    'binding'
  )
  .pipe(requirePublicationReader, ['page', 'caller', 'binding'], 'result:page')
  .pipe((repo: NeoRepository) => repo.conversationId(), 'repo', 'conversation')
  .pipe(requirePublicationConversation, ['page', 'conversation'], 'result:page')
  .pipe(
    (
      page: Page,
      request: AskPage,
      ledger: NeoConversationAskRepository,
      database: Database | undefined,
      caller: OperationCaller
    ): Promise<Result> =>
      ledger.readPage(page, {
        imageRefs: !!request.imageRefs,
        videos: !!database && isLocalUser(caller),
      }),
    ['page', 'request', 'ledger', 'database', 'caller'],
    'page'
  )
  .pipe(readAskStatus, ['page', 'presentStatus', 'database', 'caller'], 'page')
  .endAsync('page') as (
  request: AskPage,
  caller: OperationCaller,
  repo: NeoRepository,
  ledger: NeoConversationAskRepository,
  presentStatus: NeoMessageStatusPresenter,
  database: Database | undefined
) => Promise<Result>;

export function createNeoConversationAskReadOperation(
  repo: NeoRepository,
  ledger: NeoConversationAskRepository,
  presentStatus: NeoMessageStatusPresenter = (items) => [...items],
  database?: Database
) {
  return defineOperation({
    name: 'neo.conversation.asks.read',
    description: neoToolDescription('neo.conversation.asks.read'),
    policy: { safetyClass: 'read', roles: ['neo'] },
    inputSchema: AskPageInput,
    resultSchema: z.union([
      z.object({ ok: z.literal(false), reason: z.enum(['human_only', 'conversation_not_found']) }),
      z.object({
        ok: z.literal(true),
        conversationId: z.uuid(),
        items: z.array(z.union([StoredAsk, NeoConversationAskPageSchema])).max(100),
        nextAfter: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      }),
    ]),
    execute: async (page, caller) => read(page, caller, repo, ledger, presentStatus, database),
  });
}

export function requireNeoImageReader(
  input: ImageInput,
  caller: OperationCaller,
  binding: NeoBinding | null
): { value: ImageInput } | { reason: ImageFailure } {
  return isLocalUser(caller) || isNeoConversationSession(caller, binding)
    ? { value: input }
    : { reason: { ok: false, reason: 'human_only' } };
}

export function requireNeoImageConversation(
  input: ImageInput,
  repo: NeoRepository
): { value: ImageInput } | { reason: ImageFailure } {
  return repo.conversationId() === input.conversationId
    ? { value: input }
    : { reason: { ok: false, reason: 'conversation_not_found' } };
}

const readImage = (superpipe({})('neo.conversation.image.read') as PipelineAPI)
  .input(['input', 'caller', 'repo', 'ledger'])
  .pipe(
    (caller: OperationCaller, repo: NeoRepository) =>
      caller.source === 'mcp' && caller.sessionId
        ? repo.getBindingBySession(caller.sessionId)
        : null,
    ['caller', 'repo'],
    'binding'
  )
  .pipe(requireNeoImageReader, ['input', 'caller', 'binding'], 'result:image')
  .pipe(requireNeoImageConversation, ['input', 'repo'], 'result:image')
  .pipe(
    (input: ImageInput, ledger: NeoConversationAskRepository) => ledger.readImage(input),
    ['input', 'ledger'],
    'image'
  )
  .endAsync('image') as (
  input: ImageInput,
  caller: OperationCaller,
  repo: NeoRepository,
  ledger: NeoConversationAskRepository
) => Promise<ImageResult>;

export function createNeoConversationImageReadOperation(
  repo: NeoRepository,
  ledger: NeoConversationAskRepository
) {
  return defineOperation({
    name: 'neo.conversation.image.read',
    description: neoToolDescription('neo.conversation.image.read'),
    policy: { safetyClass: 'read', roles: ['neo'] },
    inputSchema: z
      .object({
        conversationId: z.uuid(),
        imageId: z
          .string()
          .regex(/^[1-9]\d{0,15}:\d{1,6}$/)
          .meta({ examples: ['1:0'] }),
      })
      .strict(),
    resultSchema: z.union([
      z.object({
        ok: z.literal(false),
        reason: z.enum(['human_only', 'conversation_not_found', 'image_not_found']),
      }),
      z.object({
        ok: z.literal(true),
        imageId: z.string(),
        mediaType: z.string(),
        data: z.string(),
      }),
    ]),
    execute: async (input, caller) => readImage(input, caller, repo, ledger),
  });
}
