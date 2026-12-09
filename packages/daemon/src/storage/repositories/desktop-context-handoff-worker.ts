import type { SessionMetadata } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';
import type { Database } from '../sqlite-compat.ts';
import { flattenDeliveryText } from '../../lib/agent/message-delivery.ts';
import { readDesktopTodos, todoWorkerReportTarget } from '../../lib/desktop/opt-in.ts';

type Handoff = NonNullable<SessionMetadata['pendingHandoff']>;

class DesktopContextHandoffRepository {
  constructor(
    private db: Database,
    private changes?: ReactiveDatabase
  ) {}

  readBrief({ sessionId, inputId: selectedInput }: { sessionId: string; inputId?: string }) {
    const db = this.db;
    const messages = new SDKMessageRepository(db);
    const target = todoWorkerReportTarget(db, sessionId);
    const receipt = target && new NeoTodoSessionRepository(db).readSent(target.todoId)?.receipt;
    const inputId = target
      ? receipt?.executionId === sessionId && receipt.inputId
      : !readDesktopTodos(db, sessionId).length && messages.getUserMessages(sessionId)[0]?.uuid;
    if (!inputId || (selectedInput && inputId !== selectedInput)) return null;
    if (messages.getStoredPromptsByUuid(sessionId, inputId).length !== 1) return null;
    const input = messages.getDeliveryContent(sessionId, inputId);
    const text = input?.sendStatus === 'consumed' ? flattenDeliveryText(input.content) : null;
    return text ? { inputId, text } : null;
  }

  listPending() {
    const rows = this.db
      .prepare(`SELECT id FROM sessions
      WHERE status = 'active' AND json_extract(metadata, '$.pendingHandoff') IS NOT NULL`)
      .all() as { id: string }[];
    return rows.map(({ id }) => id);
  }

  write(input: HandoffWrite) {
    return runHandoffWrite(this.db, input, this.changes);
  }
}

type HandoffWrite = { sessionId: string; handoff: Handoff; clear?: true };

const runHandoffWrite = (superpipe({})('write-desktop-context-handoff') as PipelineAPI)
  .input(['db', 'input', 'changes'])
  .pipe(
    (db: Database, { sessionId, handoff, clear }: HandoffWrite) =>
      db
        .prepare(`UPDATE sessions SET metadata = json_patch(metadata, ?)
        WHERE id = ? AND status = 'active' AND json_extract(metadata, '$.pendingHandoff.resumeId') IS ?`)
        .run(
          JSON.stringify({ pendingHandoff: clear ? null : handoff }),
          sessionId,
          clear ? handoff.resumeId : null
        ).changes === 1,
    ['db', 'input'],
    'written'
  )
  .pipe(
    (written: boolean, { sessionId }: HandoffWrite, changes?: ReactiveDatabase) => {
      if (written) changes?.notifyChange('sessions', { sessionId });
    },
    ['written', 'input', 'changes']
  )
  .end('written') as (db: Database, input: HandoffWrite, changes?: ReactiveDatabase) => boolean;

export const desktopContextHandoffReads = defineRepositoryOp(
  'desktop.contextHandoff.reads',
  'read',
  DesktopContextHandoffRepository,
  ['readBrief', 'listPending']
);
export const desktopContextHandoffWrites = defineRepositoryOp(
  'desktop.contextHandoff.writes',
  'write',
  DesktopContextHandoffRepository,
  ['write']
);
