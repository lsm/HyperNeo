import type { WorkInput } from '../../lib/drivers/types.ts';
import {
  boundExchange,
  exchangeEntry,
  INPUTS_AFTER,
  RECENT_INPUTS,
  recentWorkInputs,
  workEntryTime,
  workInput,
} from '../../lib/drivers/work-messages.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';
import { sdkMessageBodyAt } from './sdk-message-body-read.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';

const LANDED_INPUT = `message_type = 'user' AND parent_tool_use_id IS NULL
  AND COALESCE(send_status, 'consumed') = 'consumed'
  AND COALESCE(input_kind, '') <> 'system'
  AND COALESCE(first_block_type, 'text') = 'text'`;

interface HyperneoLastResult {
  reply: string | null;
  failed: number | null;
  at: string | null;
}

export function readHyperneoLastResult(db: BunDatabase, id: string): HyperneoLastResult | null {
  const row = db
    .prepare(
      `SELECT json_extract(${sdkMessageBodyAt('sdk_messages.rowid')}, '$.result') AS reply, json_extract(${sdkMessageBodyAt('sdk_messages.rowid')}, '$.is_error') AS failed,
              timestamp AS at
         FROM sdk_messages WHERE session_id = ? AND message_type = 'result' AND parent_tool_use_id IS NULL
          AND COALESCE(internal_compaction_turn, 0) = 0
        ORDER BY timestamp DESC LIMIT 1`
    )
    .get(id) as HyperneoLastResult | null | undefined;
  return row ?? null;
}

export function hyperneoInputText(message: string): string {
  const content = (JSON.parse(message) as { message?: { content?: unknown } }).message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .flatMap((block: { type?: string; text?: string }) =>
          block.type === 'text' && block.text ? [block.text] : []
        )
        .join(' ')
    : '';
}

export function readHyperneoInputs(db: BunDatabase, id: string, since?: number): WorkInput[] {
  const rows = (
    since === undefined
      ? db
          .prepare(
            `SELECT sdk_uuid AS inputId, timestamp, ${sdkMessageBodyAt('sdk_messages.rowid')} AS message FROM sdk_messages
              WHERE session_id = ? AND ${LANDED_INPUT} ORDER BY timestamp DESC LIMIT ${RECENT_INPUTS}`
          )
          .all(id)
          .reverse()
      : db
          .prepare(
            `SELECT sdk_uuid AS inputId, timestamp, ${sdkMessageBodyAt('sdk_messages.rowid')} AS message FROM sdk_messages
              WHERE session_id = ? AND timestamp > ? AND ${LANDED_INPUT}
              ORDER BY timestamp ASC LIMIT ${INPUTS_AFTER}`
          )
          .all(id, new Date(since).toISOString())
  ) as { inputId: string; timestamp: string; message: string }[];
  const inputs = rows.flatMap((row) => {
    const input = workInput(
      workEntryTime(row.timestamp),
      hyperneoInputText(row.message),
      JSON.parse(row.message).inputKind === 'human',
      row.inputId
    );
    return input ? [input] : [];
  });
  return recentWorkInputs(inputs, since);
}

type HyperneoExchangeRow = { timestamp: string; message: string; message_type: string };

function projectHyperneoExchange(rows: HyperneoExchangeRow[], since: number) {
  const entries = rows.flatMap((row) => {
    const user = row.message_type === 'user';
    const raw = user
      ? hyperneoInputText(row.message)
      : (JSON.parse(row.message).result as string | undefined);
    const text = raw?.trim() || (user ? '[Non-text input]' : '[No written result]');
    const entry = exchangeEntry(workEntryTime(row.timestamp), user ? 'user' : 'agent', text, since);
    return entry ? [entry] : [];
  });
  return boundExchange(entries, rows.length > 40);
}

export function readHyperneoExchange(db: BunDatabase, id: string, since: number) {
  const rows = db
    .prepare(
      `SELECT timestamp, ${sdkMessageBodyAt('sdk_messages.rowid')} AS message, message_type FROM sdk_messages
      WHERE session_id = ? AND timestamp > ? AND parent_tool_use_id IS NULL
        AND COALESCE(internal_compaction_turn, 0) = 0
        AND (message_type = 'result' OR (message_type = 'user'
          AND COALESCE(send_status, 'consumed') = 'consumed'
          AND COALESCE(first_block_type, 'text') <> 'tool_result'))
      ORDER BY timestamp DESC, rowid DESC LIMIT 41`
    )
    .all(id, new Date(since).toISOString())
    .reverse() as HyperneoExchangeRow[];
  return projectHyperneoExchange(rows, since);
}

type DetailRequest = { id: string; since?: number; inputsOnly?: boolean };

export const hyperneoWorkDetailRead = defineDbOp({
  name: 'hyperneo.workDetail',
  mode: 'read',
  run: (db: BunDatabase, { id, since, inputsOnly = false }: DetailRequest) => {
    const recentInputs = readHyperneoInputs(db, id, since);
    if (inputsOnly) return { recentInputs };
    const last = readHyperneoLastResult(db, id);
    if (since === undefined) return { recentInputs, last };
    return {
      recentInputs,
      last,
      lastHumanPromptAt: new SDKMessageRepository(db).lastHumanPromptAt(id),
      exchange: readHyperneoExchange(db, id, since),
    };
  },
});
