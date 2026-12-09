import type { Database as BunDatabase } from './sqlite-compat.ts';

const TURN_TEXT_CHARS = 4_000;

export interface WorkTurn {
  messageId: string;
  role: string;
  at: number;
  text: string;
}

interface WorkTurnRow {
  id: number;
  messageId: string;
  role: string | null;
  at: number | string | null;
  text: string | null;
}

const TURN_COLUMNS = `id, COALESCE(message_id, source_id) AS messageId, message_type AS role,
  timestamp AS at, body AS text`;

function toTurn(row: WorkTurnRow): WorkTurn {
  const text = row.text ?? '';
  const at = Number(row.at);
  return {
    messageId: row.messageId,
    role: row.role ?? 'message',
    at: Number.isFinite(at) ? at : 0,
    text: text.length > TURN_TEXT_CHARS ? `${text.slice(0, TURN_TEXT_CHARS)}…` : text,
  };
}

const TURN_SCOPES = [
  `kind = 'message' AND session_id = ?`,
  `kind IN ('codex', 'claude') AND session_id = ?`,
];

export function readWorkTurns(
  db: BunDatabase,
  sessionId: string,
  around: string | undefined,
  before: number,
  after: number
): WorkTurn[] | null {
  for (const scope of TURN_SCOPES) {
    const turns = readScopedTurns(db, scope, sessionId, around, before, after);
    if (turns) return turns;
  }
  return null;
}

export function readWorkInputTurn(
  db: BunDatabase,
  sessionId: string,
  kind: 'codex' | 'claude' | 'message',
  marker: string
): WorkTurn | null {
  const landed =
    kind === 'message'
      ? `AND EXISTS (SELECT 1 FROM sdk_messages AS sdk
        WHERE sdk.id = message_search_content.source_id AND sdk.session_id = message_search_content.session_id
          AND sdk.send_status = 'consumed' AND sdk.parent_tool_use_id IS NULL
          AND COALESCE(sdk.input_kind, '') <> 'system')`
      : `AND kind IN ('codex', 'claude')`;
  return (
    readScopedTurns(
      db,
      `kind = ? AND session_id = ? AND message_type = 'user' ${landed}
      AND (body = ? OR substr(body, 1, length(?) + 1) = ? || char(10))`,
      [kind, sessionId, marker, marker, marker],
      undefined,
      0,
      0
    )?.[0] ?? null
  );
}

function readScopedTurns(
  db: BunDatabase,
  scope: string,
  session: string | readonly string[],
  around: string | undefined,
  before: number,
  after: number
): WorkTurn[] | null {
  const parameters = typeof session === 'string' ? [session] : session;
  if (!around) {
    const rows = db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM message_search_content WHERE ${scope}
          ORDER BY timestamp DESC, id DESC LIMIT ?`
      )
      .all(...parameters, before + after + 1) as WorkTurnRow[];
    return rows.length === 0 ? null : rows.reverse().map(toTurn);
  }
  const anchor = db
    .prepare(
      `SELECT id, timestamp AS at FROM message_search_content
        WHERE ${scope} AND (message_id = ? OR source_id = ?) LIMIT 1`
    )
    .get(...parameters, around, around) as { id: number; at: number | null } | undefined;
  if (!anchor) return null;
  const earlier = db
    .prepare(
      `SELECT ${TURN_COLUMNS} FROM message_search_content
        WHERE ${scope} AND (timestamp, id) < (?, ?) ORDER BY timestamp DESC, id DESC LIMIT ?`
    )
    .all(...parameters, anchor.at, anchor.id, before) as WorkTurnRow[];
  const later = db
    .prepare(
      `SELECT ${TURN_COLUMNS} FROM message_search_content
        WHERE ${scope} AND (timestamp, id) >= (?, ?) ORDER BY timestamp, id LIMIT ?`
    )
    .all(...parameters, anchor.at, anchor.id, after + 1) as WorkTurnRow[];
  return [...earlier.reverse(), ...later].map(toTurn);
}
