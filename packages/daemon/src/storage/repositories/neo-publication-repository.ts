import { NeoRepository } from './neo-repository.ts';
import { NeoFrontInputRepository } from './neo-front-input-worker.ts';
import { SettingsRepository } from './settings-repository.ts';
import { isPublicationSpeaker, frontSessionId } from '../../lib/neo/front-mode.ts';
import { neoPublicationPageWrites } from './neo-publication-page-db.ts';
import type { readNeoPublicationPage } from '../../lib/neo/publication-read-operation.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { NeoInputOrigin } from '@hyperneo/shared/types/neo-message';
import type { NeoAsk } from '@hyperneo/shared/types/neo-snapshot';
import type {
  NeoPublication,
  NeoPublicationAppendResult,
  NeoPublicationCard,
  NeoPublicationInput,
} from '@hyperneo/shared/types/neo-publication';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import {
  admitNeoPublication,
  admitPublicationCard,
  workerSession,
} from '../../lib/neo/publication.ts';
import type { Database } from '../sqlite-compat.ts';
import type { OperationCaller } from '../../lib/operations/registry.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { readNeoConversationQuestion } from './neo-answered-card-read.ts';

export type NeoPublicationWriteResult = NeoPublicationAppendResult & { versionCreated?: true };
type AppendOptions = { unownedReplyTo?: boolean; cardQuestionId?: string };

type Row = { sequence: number; payloadJson: string; createdAt: string };
const columns = 'sequence, payload_json AS payloadJson, created_at AS createdAt';
const page = z.object({
  conversationId: z.string().uuid(),
  after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  limit: z.number().int().min(1).max(100),
  before: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

function decode(row: Row): NeoPublication {
  const {
    interim: _interim,
    corrects: _corrects,
    correctedBy: _correctedBy,
    ...message
  } = JSON.parse(row.payloadJson);
  const parsed = admitNeoPublication(message);
  if ('reason' in parsed) throw new Error('Invalid stored Neo publication');
  return {
    ...parsed.value,
    session: workerSession(parsed.value.session),
    sequence: row.sequence,
    createdAt: row.createdAt,
  };
}

function withoutNeoSession(payloadJson: string): string {
  const { session, ...stored } = JSON.parse(payloadJson) as NeoPublicationInput;
  return workerSession(session) ? payloadJson : JSON.stringify(stored);
}

function hasTrigger(
  db: Database,
  conversationId: string,
  triggerId: string,
  publicationId: string
): boolean {
  return !!db
    .prepare(`SELECT 1 FROM neo_publications WHERE conversation_id = ?
      AND json_extract(payload_json, '$.triggerId') = ? AND publication_id <> ? LIMIT 1`)
    .get(conversationId, triggerId, publicationId);
}

function findCardReply(
  db: Database,
  conversationId: string,
  reply: NonNullable<NeoPublicationInput['cardReply']>
): Row | null {
  return db
    .prepare(`SELECT ${columns} FROM neo_publications INDEXED BY idx_neo_publications_card_replies
      WHERE json_extract(payload_json, '$.cardReply.sourceMessageIds') IS NOT NULL
      AND conversation_id = ? AND (json_extract(payload_json, '$.cardReply.mutationId') = ? OR
        (json_extract(payload_json, '$.cardReply.askId') IS ? AND
         json_extract(payload_json, '$.cardReply.sourceMessageIds') = ?)) ORDER BY sequence LIMIT 1`)
    .get(
      conversationId,
      reply.mutationId,
      reply.askId ?? null,
      JSON.stringify(reply.sourceMessageIds)
    ) as Row | null;
}

function resolvePublicationCard(
  db: Database,
  input: NeoPublicationInput,
  questionId: string
): { value: NeoPublicationCard } | { reason: NeoPublicationAppendResult & { accepted: false } } {
  const prior = new NeoPublicationRepository(db).publicationReceipt(
    input.conversationId,
    input.publicationId,
    input.cardReply
  );
  if (prior)
    return prior.card?.questionId === questionId
      ? { value: prior.card }
      : { reason: { accepted: false, reason: 'publication_conflict' } };
  const question = readNeoConversationQuestion(db, `neo:${input.conversationId}`, questionId);
  return admitPublicationCard(questionId, question, !!question?.replied);
}

function appendImmutable(
  db: Database,
  draft: NeoPublicationInput,
  speaker?: string,
  options?: AppendOptions
): NeoPublicationWriteResult {
  const mode = options?.cardQuestionId ? 'immediate' : undefined;
  return db.transaction((): NeoPublicationWriteResult => {
    if (
      speaker &&
      !isPublicationSpeaker(
        draft.conversationId,
        speaker,
        new SettingsRepository(db).getGlobalSettings().neo?.front?.enabled === true
      )
    )
      return { accepted: false, reason: 'publication_superseded' };
    let input = draft;
    if (options?.cardQuestionId) {
      const card = resolvePublicationCard(db, draft, options.cardQuestionId);
      if ('reason' in card) return card.reason;
      const { card: _card, ...fields } = draft;
      input = { card: card.value, ...fields };
    }
    const { cardReply } = input;
    if (cardReply) {
      const target = db
        .prepare('SELECT matter_id, session_id FROM neo_questions WHERE id = ?')
        .get(cardReply.questionId) as {
        matter_id: string | null;
        session_id: string | null;
      } | null;
      const { askId } = cardReply;
      if (
        !target ||
        (askId === undefined
          ? target.matter_id !== null || !target.session_id
          : target.matter_id !== askId)
      )
        return { accepted: false, reason: 'invalid_publication' };
      const prior = findCardReply(db, input.conversationId, cardReply);
      if (prior) {
        const current = decode(prior);
        const previousReply = current.cardReply;
        if (
          !previousReply ||
          previousReply.askId !== cardReply.askId ||
          JSON.stringify(previousReply.sourceMessageIds) !==
            JSON.stringify(cardReply.sourceMessageIds)
        )
          return { accepted: false, reason: 'publication_conflict' };
        const receipt =
          input.publicationId === (current.revisionId ?? current.publicationId)
            ? current
            : current.revisions?.find(
                (revision) =>
                  revision.revisionId === input.publicationId ||
                  (cardReply.mutationId !== previousReply.mutationId &&
                    revision.revisionId === cardReply.mutationId)
              );
        if (receipt) {
          if (
            receipt.card?.questionId !== input.card?.questionId ||
            (receipt.card &&
              (receipt.shortText !== input.shortText || receipt.fullText !== input.fullText))
          )
            return { accepted: false, reason: 'publication_conflict' };
          return { accepted: true, created: false, publication: current };
        }
        if (
          input.artifacts &&
          current.artifacts?.some(
            (item) =>
              'type' in item &&
              !input.artifacts!.some((next) => JSON.stringify(next) === JSON.stringify(item))
          )
        )
          return { accepted: false, reason: 'publication_conflict' };
        const revisions = [...(current.revisions ?? [])];
        for (const revisionId of new Set([
          current.revisionId ?? current.publicationId,
          previousReply.mutationId,
        ])) {
          if (revisions.some((revision) => revision.revisionId === revisionId)) continue;
          revisions.push({
            revisionId,
            card: current.card,
            shortText: current.shortText,
            fullText: current.fullText,
            session: current.session,
            createdAt: current.editedAt ?? current.createdAt,
            producerInput: current.answerInput ?? current.producerInput,
            askOrigin: current.answerOrigin ?? current.askOrigin,
            awaiting: current.awaiting,
          });
        }
        const next = {
          ...(JSON.parse(prior.payloadJson) as NeoPublicationInput),
          shortText: input.shortText,
          fullText: input.fullText,
          artifacts: input.artifacts ?? current.artifacts,
          links: input.links,
          session: input.session,
          card: input.card,
          cardReply,
          revisionId: input.publicationId,
          revisions,
        };
        db.prepare('UPDATE neo_publications SET payload_json = ? WHERE sequence = ?').run(
          JSON.stringify(next),
          current.sequence
        );
        return {
          accepted: true,
          created: false,
          versionCreated: true,
          publication: { ...next, sequence: current.sequence, createdAt: current.createdAt },
        };
      }
    }
    const inputs = new NeoFrontInputRepository(db);
    const ids = [
      ...new Set([...(input.replyTo ?? []), ...(input.cardReply?.sourceMessageIds ?? [])]),
    ].filter((id) => inputs.get(input.conversationId, id)?.eligible);
    if (
      ids.length &&
      !new NeoPublicationRepository(db).get(input.conversationId, input.publicationId)
    ) {
      const owner = speaker === frontSessionId(input.conversationId) ? 'front' : 'neo';
      const claimed = options?.unownedReplyTo
        ? inputs.claimUnowned(input.conversationId, ids, owner)
        : inputs.claim(input.conversationId, ids, owner);
      if (claimed !== 'claimed')
        return {
          accepted: false,
          reason: 'publication_superseded',
        };
    }
    const payload = JSON.stringify(input);
    const inserted = db
      .prepare(`INSERT INTO neo_publications(conversation_id, publication_id, payload_json, created_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(conversation_id, publication_id) DO NOTHING
        RETURNING ${columns}`)
      .get(
        input.conversationId,
        input.publicationId,
        payload,
        new Date().toISOString()
      ) as Row | null;
    const row =
      inserted ??
      (db
        .prepare(
          `SELECT ${columns} FROM neo_publications WHERE conversation_id = ? AND publication_id = ?`
        )
        .get(input.conversationId, input.publicationId) as Row | null);
    if (!row) throw new Error('Neo publication append lost its reservation');
    const current = decode(row);
    const first = current.revisions?.[0];
    const {
      sequence: _sequence,
      createdAt: _createdAt,
      revisionId: _revisionId,
      revisions: _revisions,
      editedAt: _editedAt,
      editedBy: _editedBy,
      answerInput: _answerInput,
      answerOrigin: _answerOrigin,
      ...original
    } = current;
    const initial = first
      ? {
          ...original,
          card: first.card,
          shortText: first.shortText,
          fullText: first.fullText,
          session: workerSession(first.session),
          awaiting: first.awaiting,
        }
      : null;
    return withoutNeoSession(row.payloadJson) === payload ||
      (initial && JSON.stringify(admitNeoPublication(initial)) === JSON.stringify({ value: input }))
      ? { accepted: true, created: !!inserted, publication: decode(row) }
      : { accepted: false, reason: 'publication_conflict' };
  }, mode)();
}

const append = (superpipe({})('neo-publication-append') as PipelineAPI)
  .input(['input', 'db', 'speaker', 'options'])
  .pipe(admitNeoPublication, 'input', 'result:append')
  .pipe(
    (input: NeoPublicationInput, speaker?: string) => {
      const { publishedBy: _publishedBy, ...admitted } = input;
      const published = speaker
        ? {
            ...admitted,
            publishedBy:
              speaker === frontSessionId(input.conversationId)
                ? ('front' as const)
                : ('neo' as const),
          }
        : admitted;
      return published.cardReply
        ? {
            ...published,
            replyTo: undefined,
            cardReply: {
              ...published.cardReply,
              sourceMessageIds: [...new Set(published.cardReply.sourceMessageIds)].sort(),
            },
          }
        : published;
    },
    ['append', 'speaker'],
    'append'
  )
  .pipe(appendImmutable, ['db', 'append', 'speaker', 'options'], 'append')
  .end('append') as (
  input: unknown,
  db: Database,
  speaker?: string,
  options?: AppendOptions
) => NeoPublicationWriteResult | 'invalid_publication';

const readPage = (superpipe({})('neo-publication-page') as PipelineAPI)
  .input(['input', 'db'])
  .pipe(
    (input: unknown) => {
      const parsed = page.safeParse(input);
      return parsed.success ? { value: parsed.data } : { reason: null };
    },
    'input',
    'result:publications'
  )
  .pipe(
    (db: Database, input: z.infer<typeof page>) =>
      (
        db
          .prepare(
            input.before === undefined
              ? `SELECT ${columns} FROM neo_publications
        WHERE conversation_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`
              : `SELECT * FROM (SELECT ${columns} FROM neo_publications
        WHERE conversation_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?) ORDER BY sequence`
          )
          .all(input.conversationId, input.before ?? input.after, input.limit) as Row[]
      ).map(decode),
    ['db', 'publications'],
    'publications'
  )
  .end('publications') as (input: unknown, db: Database) => NeoPublication[] | null;

export class NeoPublicationRepository {
  constructor(private readonly db: Database) {}

  readPageCurrent(page: Parameters<typeof readNeoPublicationPage>[0], caller: OperationCaller) {
    return gatewayFor(this.db).call(neoPublicationPageWrites, 'read', page, {
      source: caller.source,
      principal: caller.principal,
      role: caller.role,
      sessionId: caller.sessionId,
    });
  }

  appendToCurrent(input: Omit<NeoPublicationInput, 'conversationId'>) {
    const conversationId = new NeoRepository(this.db).conversationId();
    return conversationId ? this.append({ ...input, conversationId }) : null;
  }

  append(input: unknown, speaker?: string, options?: AppendOptions): NeoPublicationWriteResult {
    const result = append(input, this.db, speaker, options);
    if (result === 'invalid_publication') return { accepted: false, reason: result };
    return result;
  }

  read(conversationId: string, publicationId: string): Promise<NeoPublication | null> {
    return gatewayFor(this.db).call(neoPublicationReads, 'get', conversationId, publicationId);
  }

  get(conversationId: string, publicationId: string): NeoPublication | null {
    const row = this.db
      .prepare(
        `SELECT ${columns} FROM neo_publications WHERE conversation_id = ? AND publication_id = ?`
      )
      .get(conversationId, publicationId) as Row | null;
    return row ? decode(row) : null;
  }

  publicationReceipt(
    conversationId: string,
    publicationId: string,
    reply?: NeoPublicationInput['cardReply']
  ) {
    const exact = this.get(conversationId, publicationId);
    if (!reply) return exact;
    const row = exact
      ? null
      : findCardReply(this.db, conversationId, {
          ...reply,
          sourceMessageIds: [...new Set(reply.sourceMessageIds)].sort(),
        });
    const publication = exact ?? (row && decode(row));
    if (!publication) return null;
    if ((publication.revisionId ?? publication.publicationId) === publicationId) return publication;
    return publication.revisions?.find(({ revisionId }) => revisionId === publicationId) ?? null;
  }

  toldForAsk(
    conversationId: string,
    ask: Pick<NeoAsk, 'id' | 'originSessionId' | 'originMessageId'>
  ): NeoPublication[] {
    return (
      this.db
        .prepare(
          `SELECT ${columns} FROM neo_publications WHERE conversation_id = ?
            AND (json_extract(payload_json, '$.triggerId') LIKE ?
              OR (json_extract(payload_json, '$.askOrigin.sessionId') = ?
                AND json_extract(payload_json, '$.askOrigin.messageId') = ?))
          ORDER BY sequence`
        )
        .all(
          conversationId,
          `%:${ask.id}:%`,
          ask.originSessionId,
          ask.originMessageId ?? ''
        ) as Row[]
    ).map(decode);
  }

  byTrigger(conversationId: string, triggerId: string): NeoPublication | null {
    const row = this.db
      .prepare(`SELECT ${columns} FROM neo_publications WHERE conversation_id = ?
        AND json_extract(payload_json, '$.triggerId') = ? ORDER BY sequence LIMIT 1`)
      .get(conversationId, triggerId) as Row | null;
    return row ? decode(row) : null;
  }

  toldSince(conversationId: string, askOrigin: NeoInputOrigin, since: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM neo_publications WHERE conversation_id = ?
        AND ((json_extract(payload_json, '$.askOrigin.sessionId') = ?
          AND json_extract(payload_json, '$.askOrigin.messageId') = ?)
          OR (? = 'neo:' || conversation_id AND EXISTS (
            SELECT 1 FROM json_each(payload_json, '$.replyTo') WHERE value = ?)))
        AND created_at >= ? LIMIT 1`)
      .get(
        conversationId,
        askOrigin.sessionId,
        askOrigin.messageId,
        askOrigin.sessionId,
        askOrigin.messageId,
        since
      );
  }

  hasTrigger(conversationId: string, triggerId: string, publicationId: string): boolean {
    return hasTrigger(this.db, conversationId, triggerId, publicationId);
  }

  list(conversationId: string, after = 0, limit = 50, before?: number): NeoPublication[] | null {
    return readPage({ conversationId, after, limit, before }, this.db);
  }
}

export const neoPublicationReads = defineRepositoryOp(
  'neo.publications.read',
  'read',
  NeoPublicationRepository,
  ['get']
);

export const neoPublicationWrites = defineRepositoryOp(
  'neo.publications.write',
  'write',
  NeoPublicationRepository,
  ['append', 'appendToCurrent']
);
