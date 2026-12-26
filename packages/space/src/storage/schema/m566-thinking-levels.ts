import { decodeLegacyThinking } from '@hyperneo/shared/thinking';
import { asRecord } from '../../../../daemon/src/lib/record.ts';
import type { Database } from '../../../../daemon/src/storage/sqlite-compat.ts';

type JsonEdit = (value: unknown) => void;

export const level = (value: string) => decodeLegacyThinking(value, 'level') ?? 'off';

export function rewriteLevel(value: unknown): void {
  const record = asRecord(value);
  if (typeof record?.thinkingLevel === 'string') record.thinkingLevel = level(record.thinkingLevel);
}

export function rewriteLevels(value: unknown): void {
  if (Array.isArray(value)) value.forEach(rewriteLevel);
}

export function editJson(raw: string, edit: JsonEdit): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const before = JSON.stringify(value);
  edit(value);
  const after = JSON.stringify(value);
  return before === after ? undefined : after;
}

export function rewriteJson(db: Database, table: string, column: string, edit: JsonEdit): void {
  const rows = db.query<{ row: number; raw: string }, []>(
    `SELECT rowid AS row, ${column} AS raw FROM ${table} WHERE ${column} IS NOT NULL`
  );
  const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  for (const { row, raw } of rows.iterate()) {
    const rewritten = editJson(raw, edit);
    if (rewritten !== undefined) update.run(rewritten, row);
  }
}
