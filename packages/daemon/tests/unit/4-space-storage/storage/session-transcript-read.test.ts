import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { SessionTranscriptRow } from '@hyperneo/shared';
import { deriveSdkMessageColumns } from '../../../../src/storage/sdk-message-columns.ts';
import { readSessionTranscript } from '../../../../src/storage/session-transcript-read.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

let db: Database;
beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  db.exec('PRAGMA foreign_keys=OFF');
});
afterEach(() => db.close());

function put(
  id: string,
  type: string,
  content?: unknown,
  options: {
    status?: string;
    parent?: string;
    session?: string;
    inputKind?: 'system';
    isReplay?: boolean;
    isSynthetic?: boolean;
    origin?: 'system';
    subtype?: string;
  } = {}
) {
  const message = {
    type,
    uuid: id,
    inputKind: options.inputKind,
    isReplay: options.isReplay,
    isSynthetic: options.isSynthetic,
    subtype: options.subtype,
    parent_tool_use_id: options.parent,
    message: { role: type, content },
  };
  const facts = deriveSdkMessageColumns(message);
  db.prepare(`INSERT INTO sdk_messages
    (id, session_id, message_type, sdk_message, timestamp, send_status, is_terminal, parent_tool_use_id, has_tool_result, tool_result_only, input_kind, is_replay, is_synthetic, origin, message_subtype)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    options.session ?? 's',
    type,
    JSON.stringify(message),
    '2026-01-01T12:00:00.000Z',
    options.status ?? 'consumed',
    Number(type === 'result'),
    options.parent ?? null,
    facts.has_tool_result,
    facts.tool_result_only,
    facts.input_kind,
    facts.is_replay,
    facts.is_synthetic,
    options.origin ?? null,
    options.subtype ?? null
  );
}

const text = (message: string) => [{ type: 'text', text: message }];
const tool = (i: number) => ({
  type: 'tool_use',
  id: `tool-${i}`,
  name: 'Read',
  input: { file_path: `${i}.txt` },
});
const result = (i: number, is_error = false) => [
  { type: 'tool_result', tool_use_id: `tool-${i}`, content: `result-${i}`, is_error },
];

describe('readSessionTranscript', () => {
  test('captures Read image refs on a prompt row before the wire drops tool output', () => {
    const png = Buffer.alloc(32);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    png.writeUInt32BE(6, 16);
    png.writeUInt32BE(4, 20);
    const read = {
      type: 'tool_result',
      tool_use_id: 'tool-1',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
        },
      ],
    };
    put('prompt', 'user', [read, ...text('Look at this')]);
    const [row] = readSessionTranscript(db, 's', {}).rows;
    expect(row.readImages).toEqual([
      {
        id: 'read:tool-1:0',
        toolUseId: 'tool-1',
        index: 0,
        mediaType: 'image/png',
        bytes: 32,
        width: 6,
        height: 4,
      },
    ]);
    expect(JSON.stringify(row)).not.toContain('tool_use_result');
  });

  test('pages whole turns and exposes steps only from the turn read', () => {
    for (let i = 1; i <= 11; i++) {
      put(`prompt-${i}`, 'user', `Prompt ${i}`);
      put(`reply-${i}`, 'assistant', text(`Reply ${i}`));
      put(`end-${i}`, 'result');
    }
    put('long-prompt', 'user', 'Original prompt');
    for (let i = 1; i <= 60; i++) {
      put(`call-${i}`, 'assistant', [tool(i), { type: 'thinking', thinking: `private-${i}` }]);
      if (i < 60) put(`result-${i}`, 'user', result(i));
    }
    put('child', 'assistant', [tool(61)], { parent: 'tool-60' });
    const page = readSessionTranscript(db, 's', {});
    expect(page.rows).toHaveLength(24);
    expect(page.hasMore).toBe(false);
    expect(page.rows.slice(-2).map((row) => row.id)).toEqual(['long-prompt', 'call-1']);
    expect(page.rows.at(-1)?.turn).toMatchObject({
      tools: 60,
      thinking: 60,
      ended: false,
      current: { name: 'Read', summary: '60.txt', status: 'running' },
    });
    expect(JSON.stringify(page)).not.toMatch(/private-\d|"type":"tool_use"|result-\d/);

    const expanded = readSessionTranscript(db, 's', { turnId: 'call-1' });
    expect(expanded.rows).toHaveLength(119);
    expect(expanded.rows.at(-1)?.id).toBe('call-60');
    expect(JSON.stringify(expanded)).toContain('result-1');
    expect(readSessionTranscript(db, 'other', { turnId: 'call-1' }).rows).toEqual([]);
    put('final-tool-result', 'user', result(60, true));
    expect(readSessionTranscript(db, 's', {}).rows.at(-1)?.turn).toMatchObject({
      current: { status: 'failed', summary: '60.txt' },
    });
  });

  test('keeps a queued prompt inside the running message', () => {
    put('first', 'user', 'Start');
    put('early', 'assistant', [tool(1)]);
    put('queued', 'user', 'Next', { status: 'enqueued' });
    put('late', 'assistant', [tool(2)]);
    const latest = readSessionTranscript(db, 's', {}, 1);
    expect(latest.rows.map((row) => row.id)).toEqual(['first', 'early', 'queued']);
    expect(latest.rows[1].turn).toMatchObject({ tools: 2, ended: false });
    expect(latest.hasMore).toBe(false);
  });

  test('reopening an earlier conversation preserves its turn after browsing large tool history', () => {
    put('original-prompt', 'user', text('Check the original result'));
    put('original-call', 'assistant', [tool(1)]);
    put('original-error', 'user', result(1, true));
    put('original-end', 'result');
    const original = readSessionTranscript(db, 's', {});
    expect(original.rows.at(-1)).toMatchObject({
      turn: { current: { name: 'Read', summary: '1.txt', status: 'failed' } },
    });

    db.transaction(() => {
      const session = 'busy';
      put('busy-prompt', 'user', text('Browse stored tool steps'), { session });
      for (let index = 0; index < 750; index++) {
        const blocks = [0, 1, 2].map((offset) => ({
          ...tool(index * 3 + offset),
          input: { file_path: `synthetic-${index}-${offset}`.padEnd(480, 'x') },
        }));
        put(`busy-${index}`, 'assistant', blocks, { session });
      }
      put('busy-end', 'result', undefined, { session });
    })();

    expect(readSessionTranscript(db, 'busy', {}).rows.at(-1)).toMatchObject({
      turn: { tools: 2250 },
    });
    expect(readSessionTranscript(db, 's', {})).toEqual(original);
  });

  test('pages expanded steps without crossing the next turn', () => {
    put('start', 'user', 'Start');
    for (let i = 0; i <= 200; i++) put(`call-${i}`, 'assistant', [tool(i)]);
    put('end', 'result');
    put('next', 'assistant', text('Another turn'));
    const first = readSessionTranscript(db, 's', { turnId: 'call-0' });
    expect(first.rows).toHaveLength(200);
    expect(first.hasMore).toBe(true);
    const after = first.rows.at(-1) as SessionTranscriptRow;
    const last = readSessionTranscript(db, 's', { turnId: 'call-0', after });
    expect(last).toMatchObject({ rows: [{ id: 'call-200' }], hasMore: false });
  });

  test('keeps system inputs and replayed prompts from splitting a turn', () => {
    put('first', 'user', 'Start');
    put('early', 'assistant', [tool(1)]);
    put('wake', 'user', 'Urgent event', { inputKind: 'system' });
    put('middle', 'assistant', [tool(2)]);
    put('replay', 'user', 'Replayed prompt', { isReplay: true });
    put('late', 'assistant', [tool(3)]);
    const page = readSessionTranscript(db, 's', {});
    expect(page.rows.map((row) => row.id)).toEqual(['first', 'early', 'replay']);
    expect(page.rows[1].turn).toMatchObject({ tools: 3, ended: false });
    const older = readSessionTranscript(db, 's', { before: page.rows[2] });
    expect(older.rows[1].turn).toMatchObject({ tools: 3 });
    expect(readSessionTranscript(db, 's', { turnId: 'early' }).rows.map((row) => row.id)).toEqual([
      'early',
      'middle',
      'late',
    ]);
  });

  test('updates the current tool as parallel results arrive and the transcript is rewound', () => {
    put('start', 'user', 'Start');
    put('parallel', 'assistant', [tool(1), tool(2)]);
    put('second-result', 'user', result(2, true));
    const current = () => readSessionTranscript(db, 's', {}).rows.at(-1)?.turn;
    expect(current()).toMatchObject({ tools: 2, current: { summary: '1.txt', status: 'running' } });
    put('first-result', 'user', result(1));
    expect(current()).toMatchObject({ tools: 2, current: { summary: '2.txt', status: 'failed' } });
    db.prepare('DELETE FROM sdk_messages WHERE id = ?').run('first-result');
    expect(current()).toMatchObject({ tools: 2, current: { summary: '1.txt', status: 'running' } });
  });

  test('keeps a turn whole across compaction and SDK-injected inputs', () => {
    const delivery = { origin: 'system', isSynthetic: true } as const;
    const injected = { isSynthetic: true } as const;
    put('delivery-1', 'user', 'Worker delivery: first task', delivery);
    put('think-1', 'assistant', [{ type: 'thinking', thinking: 'plan' }]);
    put('call-1', 'assistant', [tool(1)]);
    put('result-1', 'user', result(1));
    put('image-note', 'user', text('[Image: original 1320x2868]'), injected);
    put('call-2', 'assistant', [tool(2)]);
    put('result-2', 'user', result(2));
    put('compact', 'system', undefined, { subtype: 'compact_boundary' });
    put(
      'summary',
      'user',
      'This session is being continued from a previous conversation.',
      injected
    );
    put('stdout', 'user', '<local-command-stdout>Compacted </local-command-stdout>', {
      ...injected,
      isReplay: true,
    });
    put('compact-end', 'result');
    put('delivery-2', 'user', 'Worker delivery: second task', delivery);
    put('call-3', 'assistant', [tool(3)]);
    const page = readSessionTranscript(db, 's', {});
    expect(page.rows.map((row) => row.id)).toEqual([
      'delivery-1',
      'think-1',
      'delivery-2',
      'call-3',
    ]);
    expect(page.rows[1].turn).toMatchObject({ tools: 2, thinking: 1, ended: true });
    expect(page.rows[3].turn).toMatchObject({ tools: 1, ended: false });
    expect(readSessionTranscript(db, 's', { turnId: 'think-1' }).rows.map((row) => row.id)).toEqual(
      ['think-1', 'call-1', 'result-1', 'call-2', 'result-2']
    );
  });

  test('counts a page in logical messages, each a prompt with its turn', () => {
    for (let i = 1; i <= 21; i++) {
      put(`prompt-${i}`, 'user', `Prompt ${i}`);
      put(`call-${i}`, 'assistant', [tool(i)]);
      put(`end-${i}`, 'result');
    }
    const page = readSessionTranscript(db, 's', {});
    expect(page.rows).toHaveLength(40);
    expect(page.rows.slice(0, 2).map((row) => row.id)).toEqual(['prompt-2', 'call-2']);
    expect(page.hasMore).toBe(true);
    const older = readSessionTranscript(db, 's', { before: page.rows[0] });
    expect(older).toMatchObject({ rows: [{ id: 'prompt-1' }, { id: 'call-1' }], hasMore: false });
  });
});
