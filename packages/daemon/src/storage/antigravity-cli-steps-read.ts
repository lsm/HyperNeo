import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { AntigravityStep } from '../lib/drivers/antigravity-desktop-history.ts';
import { Database } from './sqlite-compat.ts';

export type AntigravityStepsRead = { path: string; stepOffset: number };
export type AntigravitySteps = { steps: AntigravityStep[]; idle: boolean };
export type Fields = Map<number, (number | Uint8Array)[]>;
type Row = {
  type: number;
  status: number;
  metadata: Uint8Array | null;
  payload: Uint8Array | null;
};

const TYPES: Record<number, string> = {
  14: 'CORTEX_STEP_TYPE_USER_INPUT',
  15: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  17: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
};
const STATUSES: Record<number, string> = {
  3: 'CORTEX_STEP_STATUS_DONE',
  6: 'CORTEX_STEP_STATUS_CANCELED',
};
const ACTIVE_STATUSES = '1, 2, 8, 9, 11';

export function decode(bytes: Uint8Array): Fields {
  const fields: Fields = new Map();
  let index = 0;
  const varint = () => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      if (index >= bytes.length) throw new Error('Truncated Antigravity step.');
      const byte = bytes[index++];
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
    }
  };
  while (index < bytes.length) {
    const key = varint();
    const wire = key % 8;
    let value: number | Uint8Array;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const length = varint();
      value = bytes.subarray(index, index + length);
      index += length;
    } else if (wire === 1 || wire === 5) {
      index += wire === 1 ? 8 : 4;
      continue;
    } else throw new Error('Unsupported Antigravity step encoding.');
    const field = Math.floor(key / 8);
    fields.set(field, [...(fields.get(field) ?? []), value]);
  }
  return fields;
}

const message = (fields: Fields, field: number) => {
  const value = fields.get(field)?.at(-1);
  return value instanceof Uint8Array ? decode(value) : undefined;
};
const text = (fields: Fields | undefined, field: number) => {
  const value = fields?.get(field)?.at(-1);
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : undefined;
};
const time = (fields: Fields, field: number) => {
  const at = message(fields, field);
  if (!at) return undefined;
  const [seconds = 0] = at.get(1) ?? [];
  const [nanos = 0] = at.get(2) ?? [];
  return new Date(Number(seconds) * 1000 + Math.floor(Number(nanos) / 1e6)).toISOString();
};

function step(row: Row): AntigravityStep {
  const metadata = decode(row.metadata ?? new Uint8Array());
  const payload = decode(row.payload ?? new Uint8Array());
  const input = message(payload, 19);
  const planner = message(payload, 20);
  return {
    type: TYPES[row.type] ?? `CORTEX_STEP_TYPE_${row.type}`,
    status: STATUSES[row.status] ?? `CORTEX_STEP_STATUS_${row.status}`,
    metadata: { createdAt: time(metadata, 1), completedAt: time(metadata, 8) },
    ...(input
      ? { userInput: { userResponse: text(input, 2), clientMessageId: text(input, 19) } }
      : {}),
    ...(planner
      ? { plannerResponse: { response: text(planner, 1), modifiedResponse: text(planner, 8) } }
      : {}),
  };
}

function decodeSteps(rows: Row[]) {
  try {
    return rows.map(step);
  } catch {
    return null;
  }
}

function readSteps(
  path: string,
  stepOffset: number,
  readonlyUri: boolean
): AntigravitySteps | null {
  const db = new Database(path, { readonly: true, readonlyUri });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500');
    const table = db
      .prepare<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'steps'`
      )
      .get();
    if (!table) return null;
    const rows = db
      .prepare<Row>(
        `SELECT step_type AS type, status, metadata, step_payload AS payload
         FROM steps ORDER BY idx LIMIT -1 OFFSET ?`
      )
      .all(stepOffset);
    const active = db
      .prepare<{ count: number }>(
        `SELECT count(*) AS count FROM steps WHERE status IN (${ACTIVE_STATUSES})`
      )
      .get();
    const steps = decodeSteps(rows);
    return steps && { steps, idle: !active?.count };
  } finally {
    db.close();
  }
}

export function readAntigravitySteps({
  path,
  stepOffset,
}: AntigravityStepsRead): AntigravitySteps | null {
  try {
    return readSteps(path, stepOffset, false);
  } catch (error) {
    if (
      !/unable to open database file|readonly database/.test(String(error)) ||
      (statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0
    )
      throw error;
    const url = pathToFileURL(path);
    url.searchParams.set('immutable', '1');
    return readSteps(url.href, stepOffset, true);
  }
}
