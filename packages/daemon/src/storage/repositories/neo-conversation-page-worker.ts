import type { NeoConversationAskPageItem } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import type { NeoSessionMessage } from '@hyperneo/shared/types/neo-session-message';
import type { NeoConversationWake } from '@hyperneo/shared/types/neo-wake';
import { presentNeoAskImageRefs } from '../../lib/neo/conversation-page.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoConversationAskRepository } from './neo-conversation-ask-repository.ts';
import type { NeoConversationCursor, NeoConversationPage } from './neo-conversation-reader.ts';
import {
  NEO_WAKE_SELECT,
  NeoConversationWakeRepository,
} from './neo-conversation-wake-repository.ts';
import { NeoPublicationRepository } from './neo-publication-repository.ts';
import { NeoSessionMessageRepository, VISIBLE_IN_NEO } from './neo-session-message-repository.ts';

export type NeoConversationEntry =
  | { cursor: NeoConversationCursor; role: 'human'; ask: NeoConversationAskPageItem }
  | { cursor: NeoConversationCursor; role: 'neo'; publication: NeoPublication }
  | { cursor: NeoConversationCursor; role: 'session'; message: NeoSessionMessage }
  | { cursor: NeoConversationCursor; role: 'wake'; wake: NeoConversationWake };
type Row = NeoConversationCursor & { id: string };

class NeoConversationPageReads {
  constructor(private readonly db: Database) {}

  entries(page: NeoConversationPage, humanView: boolean): NeoConversationEntry[] {
    const cursor = page.after ?? page.before;
    const direction = page.after ? 'ASC' : 'DESC';
    const position = cursor ? [cursor.at, cursor.role, cursor.sequence] : [];
    const beyondCursor = cursor
      ? ` AND (at, role, sequence) ${page.after ? '>' : '<'} (?, ?, ?)`
      : '';
    const sources = [
      `SELECT created_at AS at, 'human' AS role, sequence, request_id AS id
        FROM neo_conversation_asks WHERE conversation_id = ?`,
      `SELECT created_at AS at, 'neo' AS role, sequence, publication_id AS id
        FROM neo_publications WHERE conversation_id = ?`,
      `SELECT created_at AS at, 'session' AS role, sequence, message_id AS id
        FROM neo_session_messages WHERE conversation_id = ?${humanView ? ` AND ${VISIBLE_IN_NEO}` : ''}`,
      NEO_WAKE_SELECT,
    ];
    const rows = this.db
      .prepare(
        `${sources
          .map(
            (source) => `SELECT * FROM (${source}${beyondCursor}
              ORDER BY at ${direction}, sequence ${direction} LIMIT ?)`
          )
          .join(' UNION ALL ')}
        ORDER BY at ${direction}, role ${direction}, sequence ${direction} LIMIT ?`
      )
      .all(
        ...sources.flatMap(() => [page.conversationId, ...position, page.limit]),
        page.limit
      ) as Row[];
    if (!page.after) rows.reverse();
    const asks = new NeoConversationAskRepository(this.db);
    const publications = new NeoPublicationRepository(this.db);
    const sessionMessages = new NeoSessionMessageRepository(this.db);
    const wakes = new NeoConversationWakeRepository(this.db).read(
      page.conversationId,
      rows.flatMap((row) => (row.role === 'wake' ? [row.id] : []))
    );
    return rows.map((row): NeoConversationEntry => {
      const cursor = { at: row.at, role: row.role, sequence: row.sequence };
      if (row.role === 'wake') {
        const wake = wakes.get(row.id);
        if (!wake) throw new Error('Recorded wake disappeared');
        return { cursor, role: row.role, wake };
      }
      if (row.role === 'human') {
        const ask = asks.find(page.conversationId, row.id);
        if (!ask) throw new Error('Recorded human message disappeared');
        return {
          cursor,
          role: row.role,
          ask: presentNeoAskImageRefs([ask], asks.images(page.conversationId, [ask.requestId]))[0],
        };
      }
      if (row.role === 'session') {
        const message = sessionMessages.get(page.conversationId, row.id);
        if (!message) throw new Error('Recorded session message disappeared');
        return { cursor, role: row.role, message };
      }
      const publication = publications.get(page.conversationId, row.id);
      if (!publication) throw new Error('Recorded Neo message disappeared');
      return { cursor, role: row.role, publication };
    });
  }
}

export const neoConversationPageReads = defineRepositoryOp(
  'neo.conversation.page',
  'read',
  NeoConversationPageReads,
  ['entries']
);
