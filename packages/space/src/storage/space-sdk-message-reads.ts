import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import { hydrateSdkMessageBodies } from '../../../daemon/src/storage/repositories/sdk-message-body-read.ts';
import { inflatePersistedMessage } from '../../../daemon/src/storage/repositories/sdk-message-projections.ts';
import type { Database as BunDatabase } from '../../../daemon/src/storage/sqlite-compat.ts';
import { createSQLiteAsciiPrefixRange } from '../../../daemon/src/storage/sqlite-prefix-range.ts';

export function listUserMessagesByUuidPrefix(
  db: BunDatabase,
  sessionId: string,
  prefix: string
): Array<SDKUserMessage & { dbId: string; timestamp: number; sendStatus: string }> {
  const pageSize = 100;
  const { lowerBound, upperBound } = createSQLiteAsciiPrefixRange(prefix);
  const messages: Array<SDKUserMessage & { dbId: string; timestamp: number; sendStatus: string }> =
    [];
  let cursor: { timestamp: string; rowId: number } | null = null;
  for (;;) {
    const cursorClause = cursor ? 'AND (timestamp < ? OR (timestamp = ? AND rowid < ?))' : '';
    const params = cursor
      ? [
          sessionId,
          lowerBound,
          upperBound,
          cursor.timestamp,
          cursor.timestamp,
          cursor.rowId,
          pageSize,
        ]
      : [sessionId, lowerBound, upperBound, pageSize];
    const rows = db
      .prepare(
        hydrateSdkMessageBodies(
          `SELECT rowid AS row_id, id, rowid AS body_seq, timestamp, COALESCE(send_status, 'consumed') AS send_status FROM sdk_messages
	       WHERE session_id = ?
	         AND message_type = 'user'
	         AND sdk_uuid >= ?
	         AND sdk_uuid < ?
	         ${cursorClause}
	       ORDER BY timestamp DESC, rowid DESC
	       LIMIT ?`,
          'body_selection.timestamp DESC, body_selection.body_seq DESC'
        )
      )
      .all(...params) as Array<{
      row_id: number;
      id: string;
      sdk_message: string;
      timestamp: string;
      send_status: string;
    }>;
    messages.push(
      ...rows.map(
        (row) =>
          ({
            ...inflatePersistedMessage(row),
            sendStatus: row.send_status,
          }) as SDKUserMessage & { dbId: string; timestamp: number; sendStatus: string }
      )
    );
    if (rows.length < pageSize) return messages;
    const lastRow = rows[rows.length - 1];
    cursor = { timestamp: lastRow.timestamp, rowId: lastRow.row_id };
  }
}

export function hasConsumedTaskInputForSession(
  db: BunDatabase,
  sessionId: string,
  taskId: string
): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM sdk_messages
       WHERE session_id = ?
         AND task_id = ?
         AND message_type = 'user'
         AND consumed_seq IS NOT NULL
         AND task_input_eligible = 1
       LIMIT 1`
    )
    .get(sessionId, taskId);
  return row !== null && row !== undefined;
}
