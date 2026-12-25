import type { SessionMetadata } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';
import { joinedSdkMessageBody } from './sdk-message-body-read.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';
import type { Database } from '../sqlite-compat.ts';
import { flattenDeliveryText } from '../../lib/agent/message-delivery.ts';
import { DESKTOP_CONTEXT_NOTICE } from '../../lib/agent/message-queue.ts';
import { readDesktopTodos, todoWorkerReportTarget } from '../../lib/desktop/opt-in.ts';

type Handoff = NonNullable<SessionMetadata['pendingHandoff']>;

const STALLED_HANDOFFS = 3;
const body = joinedSdkMessageBody('b', 'm');
const userMessages = `sdk_messages m LEFT JOIN sdk_message_bodies b ON b.seq = m.rowid
  WHERE m.session_id = ? AND m.message_type = 'user'`;
const isHandoff = `json_extract(${body}, '$.desktopContextHandoff')`;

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

  readStall({ sessionId }: { sessionId: string }) {
    const db = this.db;
    const handoffs = db
      .prepare(`SELECT m.rowid AS seq, m.sdk_uuid AS uuid, m.timestamp FROM ${userMessages}
        AND m.origin = 'system' AND ${isHandoff} ORDER BY m.rowid DESC LIMIT ?`)
      .all(sessionId, STALLED_HANDOFFS) as { seq: number; uuid: string; timestamp: string }[];
    if (handoffs.length < STALLED_HANDOFFS) return null;
    const since = handoffs[STALLED_HANDOFFS - 1];
    const heard = db
      .prepare(`SELECT 1 FROM ${userMessages} AND m.rowid > ? AND ${isHandoff} IS NULL
        AND json_extract(${body}, '$.message.content[0].type') IS NOT 'tool_result'
        AND COALESCE(json_extract(${body}, '$.message.content[0].text'),
          json_extract(${body}, '$.message.content')) IS NOT ? LIMIT 1`)
      .get(sessionId, since.seq, DESKTOP_CONTEXT_NOTICE);
    const acted = db
      .prepare(`SELECT 1 FROM mcp_audit_log
        WHERE session_id = ? AND timestamp > ? AND tool_name = 'desktop.call'
          AND json_extract(params_summary, '$.dispatched') = 1
          AND json_extract(params_summary, '$.class') <> 'observe' LIMIT 1`)
      .get(sessionId, Date.parse(since.timestamp));
    if (heard || acted) return null;
    return { key: handoffs[0].uuid, target: todoWorkerReportTarget(db, sessionId) };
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
  ['readBrief', 'readStall', 'listPending']
);
export const desktopContextHandoffWrites = defineRepositoryOp(
  'desktop.contextHandoff.writes',
  'write',
  DesktopContextHandoffRepository,
  ['write']
);
