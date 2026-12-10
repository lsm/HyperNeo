import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { decode, type Fields } from './antigravity-cli-steps-read.ts';
import { Database } from './sqlite-compat.ts';

export type CursorStoreRead = { path: string };
export type CursorTurn = { id: string; startedAt: number; endedAt: number; replies: string[] };
export type CursorStore = { turns: CursorTurn[]; idle: boolean };

const Meta = z.object({ latestRootBlobId: z.string().regex(/^[0-9a-f]{64}$/) });
const Chat = z.object({
  role: z.string(),
  content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
});
const utf8 = new TextDecoder('utf-8', { fatal: true });

const all = (fields: Fields, field: number) =>
  (fields.get(field) ?? []).map((value) => {
    if (!(value instanceof Uint8Array)) throw new Error('Unexpected Cursor store field.');
    return value;
  });
const bytes = (fields: Fields, field: number) => {
  const value = all(fields, field).at(-1);
  if (!value) throw new Error('Missing Cursor store field.');
  return value;
};
const number = (fields: Fields, field: number) => {
  const value = fields.get(field)?.at(-1);
  if (typeof value !== 'number') throw new Error('Missing Cursor store time.');
  return value;
};
const optionalNumber = (fields: Fields, field: number) => {
  const value = fields.get(field)?.at(-1);
  return typeof value === 'number' ? value : undefined;
};

function readTurn(blob: (ref: Uint8Array) => Uint8Array, ref: Uint8Array): CursorTurn {
  const body = decode(bytes(decode(blob(ref)), 1));
  const input = decode(blob(bytes(body, 1)));
  const startedAt = number(input, 25);
  const times = [startedAt];
  const replies: string[] = [];
  for (const stepRef of all(body, 2)) {
    const step = decode(blob(stepRef));
    if (step.has(1)) {
      const text = decode(bytes(step, 1));
      replies.push(utf8.decode(all(text, 1).at(-1) ?? new Uint8Array()));
      times.push(number(text, 2));
    } else if (step.has(3)) times.push(optionalNumber(decode(bytes(step, 3)), 4) ?? 0);
    else if (step.has(2)) times.push(optionalNumber(decode(bytes(step, 2)), 60) ?? 0);
    else throw new Error('Unknown Cursor step.');
  }
  return { id: utf8.decode(bytes(input, 2)), startedAt, endedAt: Math.max(...times), replies };
}

function readStore(path: string, readonlyUri: boolean): CursorStore | null {
  const db = new Database(path, { readonly: true, readonlyUri });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500');
    const tables = db
      .prepare<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('blobs', 'meta')`
      )
      .all();
    if (tables.length !== 2) return null;
    const blobQuery = db.prepare<{ data: Uint8Array }>('SELECT data FROM blobs WHERE id = ?');
    const blob = (ref: Uint8Array) => {
      const data = blobQuery.get(Buffer.from(ref).toString('hex'))?.data;
      if (!data) throw new Error('Missing Cursor blob.');
      return new Uint8Array(data);
    };
    try {
      const value = db.prepare<{ value: string }>(`SELECT value FROM meta WHERE key = '0'`).get();
      const meta = Meta.parse(JSON.parse(Buffer.from(value?.value ?? '', 'hex').toString()));
      const root = decode(blob(Buffer.from(meta.latestRootBlobId, 'hex')));
      const lastRef = all(root, 1).at(-1);
      const last = lastRef && Chat.parse(JSON.parse(utf8.decode(blob(lastRef))));
      const idle =
        !root.has(4) &&
        last?.role === 'assistant' &&
        (typeof last.content === 'string' ||
          !last.content.some((part) => part.type === 'tool-call'));
      return { turns: all(root, 8).map((ref) => readTurn(blob, ref)), idle: !!idle };
    } catch {
      return null;
    }
  } finally {
    db.close();
  }
}

export function readCursorStore({ path }: CursorStoreRead): CursorStore | null {
  try {
    return readStore(path, false);
  } catch (error) {
    if (
      !/unable to open database file|readonly database/.test(String(error)) ||
      (statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0
    )
      throw error;
    const url = pathToFileURL(path);
    url.searchParams.set('immutable', '1');
    return readStore(url.href, true);
  }
}
