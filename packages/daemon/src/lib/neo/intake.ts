import type { UUID } from 'node:crypto';
import { neoToolDescription } from '@hyperneo/prompts';
import type { Session } from '@hyperneo/shared';
import type { SDKMessage, SDKUserMessage } from '@hyperneo/shared/sdk';
import type { NeoReplyTo } from '@hyperneo/shared/types/neo-ask';
import { neoReplyExcerpt } from '@hyperneo/shared/types/neo-ask';
import type { NeoBinding } from '@hyperneo/shared/types/neo-context';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoPreviewReference } from '@hyperneo/shared/types/neo-preview-context';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../storage/database.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { Database as SqliteDatabase } from '../../storage/sqlite-compat.ts';
import { ArtifactFileReadRepository } from '../../storage/repositories/artifact-file-read-repository.ts';
import {
  type NeoConversationAskImageRow,
  NeoConversationAskRepository,
} from '../../storage/repositories/neo-conversation-ask-repository.ts';
import { neoIntakeLookupReads } from '../../storage/repositories/neo-intake-lookup-worker.ts';
import type { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import { toMailboxMessage } from '../mailbox/entry.ts';
import type { NeoReply } from './reply-facts.ts';
import {
  ContentBlockSchema,
  MessageSessionIdSchema,
  type SessionContentSchema,
} from '../messaging/message-send.ts';
import { attribute, escapeSessionText } from '../messaging/session-envelope.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import {
  type StagedImages,
  UploadImageSchema,
  UploadVideoSchema,
} from '../rpc-handlers/attachment-upload-route.ts';
import {
  acceptStagedVideos,
  planStagedVideo,
  type PreparedVideo,
  type StagedVideo,
} from './staged-video.ts';
import { stagedVideoText } from './staged-video-text.ts';
import { voiceDiagnostic } from '../voice/diagnostics.ts';
import { echoesSpokenReply } from './live-voice-utterance.ts';
import { snapshotNeoCardQuote } from './card-quote.ts';
import { NeoReplyRefSchema } from './conversation-ask.ts';
import { neoImageSize } from './image-size.ts';
import { neoLocalTimeLine } from './local-time.ts';
import { admitNeoPreviewContext } from './preview-context.ts';
import { NeoPreviewContextSchema, NeoPreviewReferenceSchema } from './preview-context-schema.ts';

function projectionIssue(content: z.infer<typeof SessionContentSchema>): string | null {
  const projected = toMailboxMessage({
    type: 'user',
    parent_tool_use_id: null,
    message: { content },
  });
  return 'reason' in projected ? projected.reason : null;
}

const Input = z
  .object({
    sessionId: MessageSessionIdSchema,
    requestId: z.uuid(),
    content: z.union([
      z.string().min(1),
      z.array(z.union([ContentBlockSchema, UploadImageSchema, UploadVideoSchema])).min(1),
    ]),
    thumbnails: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(999_999),
            mediaType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
            data: z.base64().max(44_000),
            width: z.number().int().positive().max(100_000).optional(),
            height: z.number().int().positive().max(100_000).optional(),
          })
          .strict()
      )
      .max(20)
      .optional(),
    replyTo: NeoReplyRefSchema.optional(),
    previewContext: NeoPreviewContextSchema.optional(),
    speech: z.boolean().optional(),
    inputMode: z.enum(['text', 'dictation', 'live_voice']).optional(),
  })
  .superRefine((input, context) => {
    if (
      typeof input.content !== 'string' &&
      input.content.some(
        (block) =>
          block.type === 'file' || (block.type === 'image' && block.source.type === 'upload')
      )
    )
      return;
    const issue = projectionIssue(input.content as z.infer<typeof SessionContentSchema>);
    if (issue) context.addIssue({ code: 'custom', message: issue });
  });
const Result = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    requestId: z.string(),
    messageId: z.string(),
    created: z.boolean(),
    previewContext: NeoPreviewReferenceSchema.optional(),
  }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
type NeoIntakeRequest = Omit<z.infer<typeof Input>, 'replyTo'> & {
  replyTo?: NeoReplyTo;
  retryOf?: string;
};
type IntakeInput = Omit<NeoIntakeRequest, 'content'> & {
  content: z.infer<typeof SessionContentSchema>;
};
type IntakeResult = z.infer<typeof Result>;
type Gate<T> = { value: T } | { reason: Extract<IntakeResult, { ok: false }> };
type Target = Pick<Session, 'id' | 'status' | 'config' | 'workspacePath'>;
type NeoIntakeNotifier = (sessionId: string) => void;

type SpokenReplies = (
  sessionId: string,
  now: number
) => { text: string; endedAgoMs: number | null }[];

const MAX_VIDEOS_PER_MESSAGE = 6;
const noNotification: NeoIntakeNotifier = () => {};
const nothingSpoken: SpokenReplies = () => [];

export function admitNeoLiveVoice(
  input: IntakeInput,
  stored: NeoConversationAsk | null,
  spoken: ReturnType<SpokenReplies>,
  root: IntakeTarget
): Gate<IntakeTarget> {
  return input.inputMode === 'live_voice' && !stored && echoesSpokenReply(input.content, spoken)
    ? {
        reason: {
          ok: false,
          reason: "live_voice_echo: The microphone heard Neo's own spoken reply.",
        },
      }
    : { value: root };
}

export function admitNeoIntake(input: IntakeInput, caller: OperationCaller): Gate<IntakeInput> {
  return caller.source === 'rpc' && caller.principal === 'local'
    ? { value: input }
    : { reason: { ok: false, reason: 'Only the human can submit a Neo ask.' } };
}

export function requireNeoIntakeTarget(
  input: IntakeInput,
  binding: NeoBinding | null,
  session: Target | null
): Gate<Target> {
  if (binding?.kind !== 'neo' || binding.sessionId !== input.sessionId)
    return { reason: { ok: false, reason: 'Open a Neo conversation before sending.' } };
  if (!session || session.id !== input.sessionId || session.status === 'archived')
    return { reason: { ok: false, reason: 'This Neo conversation is no longer available.' } };
  return { value: session };
}

type StoredBlock = { type: string; text?: string };

export function readStoredEnvelope(
  blocks: readonly StoredBlock[] | null,
  requestId: string
): { enveloped: boolean; head: string | null } {
  const all = blocks ?? [];
  const last = all.at(-1);
  const open = new RegExp(`^\\s*<human-message id="${attribute(requestId)}"`);
  const openIndex = all.findIndex((block) => block.type === 'text' && open.test(block.text ?? ''));
  const closes = last?.type === 'text' && /^\s*<\/human-message>\s*$/.test(last.text ?? '');
  if (!closes || openIndex < 0 || openIndex > 1 || openIndex >= all.length - 1)
    return { enveloped: false, head: null };
  const before = all
    .slice(0, openIndex)
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
    .trim();
  return { enveloped: true, head: before || null };
}

export function neoIntakeMessage(
  input: IntakeInput,
  sessionId: string = input.sessionId,
  reply: NeoReply | null = null,
  localTime: string | null = null,
  stored?: SDKMessage,
  previewContext: NeoPreviewReference | null = null,
  saidBlock: string | null = null
): SDKUserMessage & {
  uuid: UUID;
  inputKind: 'human';
  retryOf?: string;
  replyTo?: NeoReplyTo;
  previewContext?: NeoPreviewReference;
  humanContent?: SDKUserMessage['message']['content'];
} {
  const content =
    typeof input.content === 'string'
      ? [{ type: 'text' as const, text: input.content }]
      : input.content;
  const fact =
    ((reply?.owner ?? reply?.ask?.sessionId) === sessionId ? neoReplyFact(reply) : null) ??
    neoQuoteFact(input.replyTo);
  const storedBlocks =
    stored?.type === 'user' && Array.isArray(stored.message.content)
      ? stored.message.content
      : null;
  const has = (text: string) =>
    storedBlocks?.some(
      (block: { type: string; text?: string }) =>
        block.type === 'text' && block.text?.startsWith(text) === true
    ) === true;
  const storedShape = readStoredEnvelope(storedBlocks, input.requestId);
  const enveloped = storedShape.enveloped;
  const legacy = stored !== undefined && !enveloped;
  const storedSaid = storedBlocks?.find(
    (block: { type: string; text?: string }) =>
      block.type === 'text' && block.text?.startsWith('<already-said>') === true
  );
  const said = saidBlock ?? (storedSaid?.type === 'text' ? (storedSaid.text ?? null) : null);
  const previewFact = previewContext
    ? `Preview context: registered artifact ${previewContext.artifactId}, exact SHA-256 snapshot ${previewContext.snapshot}.`
    : null;
  const sourceFact = input.inputMode ? `[input: ${input.inputMode}]` : null;
  const storedHumanContent = (stored as { humanContent?: unknown } | undefined)?.humanContent;
  if (legacy) {
    const facts = [
      has('(local time: ') ? null : localTime,
      has('Preview context: ') ? null : previewFact,
    ].filter((text): text is string => Boolean(text));
    return {
      type: 'user',
      uuid: input.requestId as UUID,
      session_id: sessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          ...facts.map((text) => ({ type: 'text' as const, text })),
          ...(stored?.type === 'user' ? stored.message.content : content),
        ],
      },
      inputKind: 'human',
      ...(input.retryOf ? { retryOf: input.retryOf } : {}),
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(previewContext ? { previewContext } : {}),
      ...(storedHumanContent !== undefined
        ? { humanContent: storedHumanContent as SDKUserMessage['message']['content'] }
        : facts.length
          ? { humanContent: content }
          : {}),
    };
  }
  const head =
    storedShape.head ??
    [said, [localTime, sourceFact].filter(Boolean).join(' '), previewFact]
      .filter(Boolean)
      .join('\n');
  const askId = reply?.question?.askId ?? reply?.ask?.id ?? null;
  const questionId = reply?.question?.id ?? null;
  const reference = [
    questionId ? ` question="${attribute(questionId)}"` : '',
    askId ? ` ask="${attribute(askId)}"` : '',
  ].join('');
  const envelope = [
    `id="${attribute(input.requestId)}"`,
    askId ? `ask="${attribute(askId)}"` : '',
    questionId ? `question="${attribute(questionId)}"` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const human = content.map((block) =>
    block.type === 'text' ? { ...block, text: escapeSessionText(block.text) } : block
  );
  return {
    type: 'user',
    uuid: input.requestId as UUID,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        ...(head ? [{ type: 'text' as const, text: `${head}\n` }] : []),
        {
          type: 'text' as const,
          text: `<human-message ${envelope}>\n${fact ? '' : '\n'}`,
        },
        ...(fact
          ? [
              {
                type: 'text' as const,
                text: `<reference${reference}>\n${escapeSessionText(fact)}\n</reference>\n\n`,
              },
            ]
          : []),
        ...human,
        { type: 'text' as const, text: '\n\n</human-message>' },
      ],
    },
    inputKind: 'human',
    ...(input.retryOf ? { retryOf: input.retryOf } : {}),
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    ...(previewContext ? { previewContext } : {}),
    humanContent: content,
  };
}

export function neoRetryLocalTime(stored: SDKMessage | undefined, fresh: string): string | null {
  if (!stored) return fresh;
  const content = stored.type === 'user' ? stored.message.content : null;
  if (!Array.isArray(content)) return null;
  const humanContent = (stored as { humanContent?: unknown }).humanContent;
  const words = Array.isArray(humanContent) ? humanContent.length : 0;
  const facts = words ? content.slice(0, -words) : content;
  for (const block of facts) {
    if (block.type !== 'text') continue;
    if (block.text.trimStart().startsWith('<human-message')) break;
    const line = block.text
      .split('\n')
      .find((candidate: string) => candidate.startsWith('(local time: '));
    const time = line?.match(/^\(local time: [^)]*\)/)?.[0];
    if (time) return time;
  }
  return null;
}

export function neoReplyFact(reply: NeoReply | null): string | null {
  if (reply?.question) return reply.question.text;
  if (reply?.todo) return reply.todo.title;
  return reply?.replyTo.kind === 'ask' && reply.ask ? reply.ask.title : null;
}

export function neoQuoteFact(replyTo: NeoReplyTo | undefined): string | null {
  if (replyTo?.kind !== 'message' || !replyTo.excerpt) return null;
  return replyTo.excerpt;
}

export function neoReplySnapshot(
  replyTo: NeoReplyTo | undefined,
  publication: NeoPublication | null,
  quoted: NeoConversationAsk | null,
  stored: NeoConversationAsk | null,
  reply: NeoReply | null = null
): NeoReplyTo | undefined {
  if (stored) return stored.replyTo;
  if (replyTo?.kind !== 'message')
    return (
      replyTo &&
      snapshotNeoCardQuote(
        replyTo,
        reply?.question?.text ?? reply?.todo?.title ?? reply?.ask?.title
      )
    );
  const text = publication
    ? publication.shortText?.trim() || publication.fullText.trim()
    : quoted
      ? neoAskText(quoted.content, '\n').trim() || '(attachment)'
      : '';
  const excerpt = neoReplyExcerpt(text);
  return {
    kind: replyTo.kind,
    id: replyTo.id,
    ...(publication ? { author: 'neo' as const } : quoted ? { author: 'user' as const } : {}),
    ...(excerpt ? { excerpt } : {}),
  };
}

export function requireNeoIntakeConversation(conversation: string | null): Gate<string> {
  return conversation && z.uuid().safeParse(conversation).success
    ? { value: conversation }
    : { reason: { ok: false, reason: 'The public Neo conversation is no longer available.' } };
}

export function requireNeoRootTarget(
  admitted: IntakeTarget,
  root: NeoBinding | null,
  session: Target | null
): Gate<IntakeTarget> {
  return root && session?.id === root.sessionId && session.status !== 'archived'
    ? { value: { ...admitted, binding: root, target: session } }
    : { reason: { ok: false, reason: 'This Neo conversation is no longer available.' } };
}

type StagedVideos = { staging: string; workspace: string; plans: StagedVideo[] };

async function persistNeoIntake(
  message: ReturnType<typeof neoIntakeMessage>,
  session: Target,
  db: Database,
  conversationId: string,
  liveVoice: boolean,
  staged: StagedVideos | undefined
): Promise<IntakeResult> {
  const database = db.getDatabase();
  async function accept(videos: PreparedVideo[]): Promise<IntakeResult> {
    const receipt = await new NeoConversationAskRepository(database).acceptPrompt(
      conversationId,
      message,
      session.config.queryMode === 'manual' ? 'manual' : 'immediate',
      db.getSDKMessageRepo(),
      db.getJobQueueRepo(),
      videos,
      liveVoice
    );
    return receipt.accepted
      ? {
          ok: true,
          requestId: message.uuid,
          messageId: receipt.ask.requestId,
          created: receipt.created,
          ...(receipt.ask.previewContext ? { previewContext: receipt.ask.previewContext } : {}),
        }
      : {
          ok: false,
          reason:
            receipt.reason === 'ask_conflict'
              ? 'This request id already belongs to a different ask.'
              : 'This ask could not be admitted to the public conversation.',
        };
  }
  const receipt = staged
    ? await acceptStagedVideos(database, staged.staging, staged.workspace, staged.plans, accept)
    : await accept([]);
  if (liveVoice && receipt.ok && receipt.created)
    voiceDiagnostic('voice.input.accepted', {
      sessionId: session.id,
      messageId: message.uuid,
      atMs: Date.now(),
    });
  return receipt;
}

export function neoIntakeImages(input: IntakeInput): NeoConversationAskImageRow[] {
  if (typeof input.content === 'string') return [];
  const thumbnails = new Map((input.thumbnails ?? []).map((thumb) => [thumb.index, thumb]));
  return input.content.flatMap((block, index) => {
    if (block.type !== 'image' || block.source.type !== 'base64') return [];
    const thumb = thumbnails.get(index);
    const read = neoImageSize(block.source.data);
    return [
      {
        index,
        width: read?.width ?? thumb?.width ?? null,
        height: read?.height ?? thumb?.height ?? null,
        thumbnail: thumb ? { mediaType: thumb.mediaType, data: thumb.data } : null,
      },
    ];
  });
}

function recordNeoIntakeImages(
  receipt: IntakeResult,
  input: IntakeInput,
  conversationId: string,
  db: Database
): IntakeResult {
  if (!receipt.ok) return receipt;
  try {
    const images = neoIntakeImages(input);
    if (images.length)
      new NeoConversationAskRepository(db.getDatabase()).recordImages(
        conversationId,
        receipt.requestId,
        images
      );
  } catch {}
  return receipt;
}

export function neoAskText(content: IntakeInput['content'], separator = ' '): string {
  return typeof content === 'string'
    ? content
    : content
        .flatMap((block: { type: string; text?: string }) =>
          block.type === 'text' && block.text ? [block.text] : []
        )
        .join(separator);
}

function notifyNeoIntakeAcceptance(
  receipt: IntakeResult,
  notify: NeoIntakeNotifier,
  root: IntakeTarget
): IntakeResult {
  if (receipt.ok) {
    try {
      notify(root.target.id);
    } catch {}
  }
  return receipt;
}

type IntakeTarget = { binding: NeoBinding; target: Target; conversationId: string };

export async function resolveNeoIntakeImages(
  input: NeoIntakeRequest,
  stored: NeoConversationAsk | null,
  images?: StagedImages
): Promise<Gate<IntakeInput>> {
  if (typeof input.content === 'string') return { value: { ...input, content: input.content } };
  const resolved = images
    ? await images(input.content, Array.isArray(stored?.content) ? stored.content : undefined)
    : { value: input.content };
  if ('reason' in resolved) return { reason: { ok: false, reason: resolved.reason } };
  const content = resolved.value as z.infer<typeof SessionContentSchema>;
  const issue = projectionIssue(content);
  return issue ? { reason: { ok: false, reason: issue } } : { value: { ...input, content } };
}

async function resolveNeoIntakeAttachments(
  input: NeoIntakeRequest,
  stored: NeoConversationAsk | null,
  images: StagedImages | undefined,
  staging: string | undefined,
  root: IntakeTarget,
  database: SqliteDatabase
): Promise<Gate<{ input: IntakeInput; videos?: StagedVideos }>> {
  const workspace = root.target.workspacePath;
  let videos: StagedVideos | undefined;
  if (Array.isArray(input.content) && input.content.some((block) => block.type === 'file')) {
    if (input.content.filter((block) => block.type === 'file').length > MAX_VIDEOS_PER_MESSAGE)
      return {
        reason: {
          ok: false,
          reason: `A message can include at most ${MAX_VIDEOS_PER_MESSAGE} videos.`,
        },
      };
    if (!staging || !workspace)
      return { reason: { ok: false, reason: 'Session workspace is unavailable.' } };
    const artifacts = stored ? new ArtifactFileReadRepository(database) : undefined;
    const plans: StagedVideo[] = [];
    const content = input.content.map((block, index) => {
      if (block.type !== 'file') return block;
      const video = planStagedVideo(input.requestId, index, block);
      const previous = artifacts?.get(video.artifactId);
      const path = previous?.source_path ?? video.path;
      plans.push({ ...video, path });
      const blockAtIndex = Array.isArray(stored?.content) ? stored.content[index] : undefined;
      const legacy =
        previous && blockAtIndex?.type === 'text' && blockAtIndex.text === stagedVideoText(path);
      return {
        type: 'text' as const,
        text: stagedVideoText(path, legacy ? undefined : video.artifactId),
      };
    });
    videos = { staging, workspace, plans };
    input = { ...input, content };
  }
  const resolved = await resolveNeoIntakeImages(input, stored, images);
  return 'reason' in resolved ? resolved : { value: { input: resolved.value, videos } };
}

const readNeoIntakeTarget = (superpipe({})('neo-intake-target') as PipelineAPI)
  .input(['input', 'db', 'repo'])
  .pipe(
    (input: IntakeInput, repo: NeoRepository) => repo.getBindingBySession(input.sessionId),
    ['input', 'repo'],
    'binding'
  )
  .pipe(
    (input: IntakeInput, db: Database) => db.getSession(input.sessionId),
    ['input', 'db'],
    'session'
  )
  .pipe(requireNeoIntakeTarget, ['input', 'binding', 'session'], 'result:admission')
  .pipe((repo: NeoRepository) => repo.conversationId(), 'repo', 'conversation')
  .pipe(requireNeoIntakeConversation, 'conversation', 'result:admission')
  .pipe(
    (binding: NeoBinding, target: Target, conversationId: string) => ({
      value: { binding, target, conversationId },
    }),
    ['binding', 'session', 'admission'],
    'result:admission'
  )
  .end('admission') as (
  input: IntakeInput,
  db: Database,
  repo: NeoRepository
) => IntakeTarget | Extract<IntakeResult, { ok: false }>;

function admitNeoIntakeTarget(
  input: IntakeInput,
  db: Database,
  repo: NeoRepository
): Gate<IntakeTarget> {
  const read = readNeoIntakeTarget(input, db, repo);
  return 'ok' in read ? { reason: read } : { value: read };
}

const runIntake = (superpipe({})('neo.message.send') as PipelineAPI)
  .input(['input', 'caller', 'db', 'repo', 'notify', 'images', 'staging', 'spoken'])
  .pipe(admitNeoIntake, ['input', 'caller'], 'result:receipt')
  .pipe(admitNeoIntakeTarget, ['input', 'db', 'repo'], 'result:receipt')
  .pipe((db: Database) => db.getDatabase(), 'db', 'database')
  .pipe(
    (input: IntakeInput, admitted: IntakeTarget, database: SqliteDatabase) =>
      gatewayFor(database).call(
        neoIntakeLookupReads,
        'lookup',
        admitted.conversationId,
        input.requestId,
        input.replyTo
      ),
    ['input', 'receipt', 'database'],
    'asks'
  )
  .pipe((asks: { reply: NeoReply | null }) => asks.reply, 'asks', 'reply')
  .pipe(
    (
      input: IntakeInput,
      asks: {
        publication: NeoPublication | null;
        quoted: NeoConversationAsk | null;
        stored: NeoConversationAsk | null;
      },
      reply: NeoReply | null
    ): IntakeInput => {
      const replyTo = neoReplySnapshot(
        input.replyTo,
        asks.publication,
        asks.quoted,
        asks.stored,
        reply
      );
      return replyTo ? { ...input, replyTo } : input;
    },
    ['input', 'asks', 'reply'],
    'input'
  )
  .pipe(
    (admitted: IntakeTarget, repo: NeoRepository, db: Database) => {
      const root = repo.defaultBinding();
      return requireNeoRootTarget(admitted, root, root ? db.getSession(root.sessionId) : null);
    },
    ['receipt', 'repo', 'db'],
    'result:receipt'
  )
  .pipe((root: IntakeTarget) => root, 'receipt', 'root')
  .pipe((asks: { stored: NeoConversationAsk | null }) => asks.stored, 'asks', 'storedAsk')
  .pipe(
    (root: IntakeTarget, spoken: SpokenReplies = nothingSpoken) =>
      spoken(root.target.id, Date.now()),
    ['root', 'spoken'],
    'spokenReplies'
  )
  .pipe(admitNeoLiveVoice, ['input', 'storedAsk', 'spokenReplies', 'root'], 'result:receipt')
  .pipe(
    resolveNeoIntakeAttachments,
    ['input', 'storedAsk', 'images', 'staging', 'root', 'database'],
    'result:receipt'
  )
  .pipe((resolved: { input: IntakeInput }) => resolved.input, 'receipt', 'input')
  .pipe((resolved: { videos?: StagedVideos }) => resolved.videos, 'receipt', 'videos')
  .pipe(
    (
      input: IntakeInput,
      asks: { stored: NeoConversationAsk | null },
      db: Database,
      caller: OperationCaller
    ) =>
      admitNeoPreviewContext(
        input.previewContext,
        asks.stored?.previewContext,
        db.getDatabase(),
        caller
      ),
    ['input', 'asks', 'db', 'caller'],
    'result:receipt'
  )
  .pipe((context: NeoPreviewReference | null) => context, 'receipt', 'previewContext')
  .pipe(
    (input: IntakeInput, root: IntakeTarget, database: SqliteDatabase) =>
      gatewayFor(database).call(
        neoIntakeLookupReads,
        'storedPrompt',
        root.target.id,
        input.requestId
      ),
    ['input', 'root', 'database'],
    'storedPrompt'
  )
  .pipe(
    (
      input: IntakeInput,
      root: IntakeTarget,
      reply: NeoReply | null,
      stored: SDKMessage | undefined,
      previewContext: NeoPreviewReference | null
    ) =>
      neoIntakeMessage(
        input,
        root.target.id,
        reply,
        neoRetryLocalTime(
          stored,
          neoLocalTimeLine(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone)
        ),
        stored,
        previewContext
      ),
    ['input', 'root', 'reply', 'storedPrompt', 'previewContext'],
    'message'
  )
  .pipe(
    (
      message: ReturnType<typeof neoIntakeMessage>,
      root: IntakeTarget,
      db: Database,
      input: IntakeInput,
      videos: StagedVideos | undefined
    ) =>
      persistNeoIntake(
        message,
        root.target,
        db,
        root.conversationId,
        input.inputMode === 'live_voice',
        videos
      ),
    ['message', 'root', 'db', 'input', 'videos'],
    'receipt'
  )
  .pipe(
    (receipt: IntakeResult, input: IntakeInput, root: IntakeTarget, db: Database) =>
      recordNeoIntakeImages(receipt, input, root.conversationId, db),
    ['receipt', 'input', 'root', 'db'],
    'receipt'
  )
  .pipe(notifyNeoIntakeAcceptance, ['receipt', 'notify', 'root'], 'receipt')
  .endAsync('receipt') as (
  input: NeoIntakeRequest,
  caller: OperationCaller,
  db: Database,
  repo: NeoRepository,
  notify: NeoIntakeNotifier,
  images?: StagedImages,
  staging?: string,
  spoken?: SpokenReplies
) => Promise<IntakeResult>;

export const retryNeoIntake = runIntake;

export function createNeoIntakeOperation(
  db: Database,
  repo: NeoRepository,
  notify: NeoIntakeNotifier = noNotification,
  images?: StagedImages,
  staging?: string,
  spoken?: SpokenReplies
) {
  return defineOperation({
    name: 'neo.message.send',
    description: neoToolDescription('neo.message.send'),
    inputSchema: Input,
    resultSchema: Result,
    policy: { safetyClass: 'human_only' },
    execute: (input, caller) => runIntake(input, caller, db, repo, notify, images, staging, spoken),
  });
}
