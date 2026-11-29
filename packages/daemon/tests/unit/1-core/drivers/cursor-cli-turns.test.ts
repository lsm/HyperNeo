import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCursorDiscovery } from '../../../../src/lib/drivers/cursor-discovery.ts';
import { readCursorStore } from '../../../../src/storage/cursor-cli-store-read.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const id = '7c3e9a10-4b2d-4f6e-9a8b-0c1d2e3f4a5b';
const base = Date.parse('2026-11-29T07:20:00Z');

const varint = (value: number) => {
  const bytes: number[] = [];
  for (; value >= 0x80; value = Math.floor(value / 128)) bytes.push((value % 128) | 0x80);
  return [...bytes, value];
};
const field = (number: number, value: number | string | Uint8Array) => {
  if (typeof value === 'number') return [...varint(number * 8), ...varint(value)];
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const message = (...fields: number[][]) => new Uint8Array(fields.flat());

let home: string;
let blobs: Map<string, Uint8Array>;
const put = (data: Uint8Array | string) => {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const ref = createHash('sha256').update(bytes).digest();
  blobs.set(ref.toString('hex'), bytes);
  return new Uint8Array(ref);
};
const user = (messageId: string, text: string, at: number) =>
  put(message(field(1, text), field(2, messageId), field(25, base + at), field(26, base + at)));
const thinking = (start: number, end: number) =>
  put(
    message(
      field(
        3,
        message(
          field(1, 'Thinking.'),
          field(2, end - start),
          field(3, base + start),
          field(4, base + end)
        )
      )
    )
  );
const reply = (text: string, at: number) =>
  put(message(field(1, message(field(1, text), field(2, base + at)))));
const tool = (start: number, end: number) =>
  put(
    message(field(2, message(field(57, 'call-1'), field(59, base + start), field(60, base + end))))
  );
const turn = (input: Uint8Array, ...steps: Uint8Array[]) =>
  put(message(field(1, message(field(1, input), ...steps.map((step) => field(2, step))))));
const chat = (role: string, content: unknown[] = [{ type: 'text', text: 'x' }]) =>
  put(JSON.stringify({ role, content }));

function writeStore(root: number[][] | null, meta?: string) {
  const folder = join(home, '.cursor/acp-sessions', id);
  mkdirSync(folder, { recursive: true });
  const db = new Database(join(folder, 'store.db'));
  db.exec(
    'CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)'
  );
  const rootId = root ? Buffer.from(put(message(...root))).toString('hex') : '';
  const insert = db.prepare('INSERT INTO blobs VALUES (?, ?)');
  for (const [key, data] of blobs) insert.run(key, data);
  const json = meta ?? JSON.stringify({ agentId: id, latestRootBlobId: rootId, createdAt: base });
  db.prepare('INSERT INTO meta VALUES (?, ?)').run('0', Buffer.from(json).toString('hex'));
  db.close();
}

const adapter = () => {
  const cursor = createCursorDiscovery('cursor-agent', home, 'fixture', undefined, async (read) =>
    readCursorStore(read)
  );
  const { turns } = cursor;
  if (!turns) throw new Error('turns is not offered');
  return { capabilities: cursor.capabilities, turns };
};
const ref = { adapter: 'cursor-cli', id };
const facts = (result: Awaited<ReturnType<ReturnType<typeof adapter>['turns']>>) =>
  result.ok ? result.value.turns.map(({ cursor: _, ...fact }) => fact) : result;

function threeTurns(last: number[][]) {
  return [
    field(1, chat('system')),
    field(1, chat('user')),
    field(1, chat('assistant')),
    field(8, turn(user('input-1', 'Name a lighthouse.', 0), thinking(1, 2), reply('Fastnet', 3))),
    field(
      8,
      turn(
        user('input-2', 'Find it.', 10),
        reply('Looking.', 11),
        tool(12, 14),
        reply('See https://example.test/a', 15),
        reply('Final: https://example.test/b', 16)
      )
    ),
    field(8, turn(user('input-3', 'A third.', 20), reply('Working on it.', 21))),
    ...last,
  ];
}

describe('createCursorDiscovery.turns', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cursor-turns-'));
    blobs = new Map();
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('lists finished turns oldest first with store times and pages with the cursor', async () => {
    writeStore(threeTurns([]));
    const cursor = adapter();
    expect(cursor.capabilities).toContain('turns');

    const first = await cursor.turns(ref);

    expect(facts(first)).toEqual([
      {
        id: 'input-1',
        startedAt: base,
        endedAt: base + 3,
        ended: 'done',
        inputs: ['input-1'],
        urls: [],
        finalUrls: [],
        complete: true,
      },
      {
        id: 'input-2',
        startedAt: base + 10,
        endedAt: base + 16,
        ended: 'done',
        inputs: ['input-2'],
        urls: ['https://example.test/a', 'https://example.test/b'],
        finalUrls: ['https://example.test/b'],
        complete: true,
      },
      {
        id: 'input-3',
        startedAt: base + 20,
        endedAt: base + 21,
        ended: 'done',
        inputs: ['input-3'],
        urls: [],
        finalUrls: [],
        complete: true,
      },
    ]);
    const after = first.ok ? first.value.turns[0].cursor : undefined;
    expect(facts(await cursor.turns(ref, after, 1))).toMatchObject([{ id: 'input-2' }]);
  });

  it('leaves out the last turn while Cursor is still writing it', async () => {
    writeStore(threeTurns([field(4, JSON.stringify({ role: 'assistant', content: [] }))]));
    const pending = await adapter().turns(ref);
    blobs = new Map();
    rmSync(join(home, '.cursor'), { recursive: true });
    writeStore([...threeTurns([]), field(1, chat('tool', [{ type: 'tool-result' }]))]);
    const afterTool = await adapter().turns(ref);

    expect(pending.ok && pending.value.turns.map((t) => t.id)).toEqual(['input-1', 'input-2']);
    expect(afterTool.ok && afterTool.value.turns.map((t) => t.id)).toEqual(['input-1', 'input-2']);
  });

  it('rejects a session without a store, an id that is not a session id and a bad cursor', async () => {
    const cursor = adapter();

    expect(await cursor.turns(ref)).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await cursor.turns({ ...ref, id: '../x' })).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(await cursor.turns(ref, 'nope')).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('rejects a store it cannot read instead of guessing', async () => {
    writeStore(null);
    const empty = await adapter().turns(ref);
    rmSync(join(home, '.cursor'), { recursive: true });
    writeStore([field(8, turn(user('input-1', 'Hi', 0), put(message(field(9, 'unknown step')))))]);
    const unknownStep = await adapter().turns(ref);
    rmSync(join(home, '.cursor'), { recursive: true });
    writeStore(null, 'not json');
    const badMeta = await adapter().turns(ref);
    rmSync(join(home, '.cursor'), { recursive: true });
    writeStore([field(8, new Uint8Array(32))]);
    const missingBlob = await adapter().turns(ref);

    expect(empty).toMatchObject({ ok: false, reason: 'not_found' });
    expect(unknownStep).toMatchObject({ ok: false, reason: 'not_found' });
    expect(badMeta).toMatchObject({ ok: false, reason: 'not_found' });
    expect(missingBlob).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('offers turns only when it can read the store', () => {
    expect(createCursorDiscovery('cursor-agent', home, 'fixture').capabilities).not.toContain(
      'turns'
    );
  });
});
