import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoConversationAskRepository } from './neo-conversation-ask-repository.ts';
import { extractTextBlockContents } from './sdk-message-projections.ts';

const PAGE = 100;

function namesPath(text: string, folder: string): boolean {
  return text
    .split(folder)
    .some(
      (part, index, parts) =>
        index < parts.length - 1 &&
        !/[\p{L}\p{N}_./~-]$/u.test(part) &&
        !/^[\p{L}\p{N}_./~-]/u.test(parts[index + 1])
    );
}

class NeoNamedFolderReads {
  constructor(private readonly db: Database) {}

  named(conversationId: string, sessionId: string, folder: string): boolean {
    const inputs = new NeoConversationAskRepository(this.db);
    let before = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const page = inputs.list(conversationId, 0, PAGE, before) ?? [];
      if (
        page.some(
          ({ askOrigin, content }) =>
            askOrigin.sessionId === sessionId &&
            namesPath(
              extractTextBlockContents({ message: { content } }, 'join-all').join('\n'),
              folder
            )
        )
      )
        return true;
      if (page.length < PAGE) return false;
      before = page[0].sequence;
    }
  }
}

export const neoNamedFolderReads = defineRepositoryOp(
  'neo.namedFolder',
  'read',
  NeoNamedFolderReads,
  ['named'],
  ['named']
);
