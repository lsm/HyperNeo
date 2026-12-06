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
  } = {}
) {
  const message = {
    type,
    uuid: id,
    inputKind: options.inputKind,
    isReplay: options.isReplay,
    parent_tool_use_id: options.parent,
    message: { role: type, content },
  };
  const facts = deriveSdkMessageColumns(message);
  db.prepare(`INSERT INTO sdk_messages
    (id, session_id, message_type, sdk_message, timestamp, send_status, is_terminal, parent_tool_use_id, has_tool_result, tool_result_only, input_kind, is_replay)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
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
    facts.is_replay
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
    expect(page.rows).toHaveLength(20);
    expect(page.hasMore).toBe(true);
    expect(page.rows.slice(-2).map((row) => row.id)).toEqual(['long-prompt', 'call-1']);
    expect(page.rows.at(-1)?.turn).toMatchObject({
      tools: 60,
      thinking: 60,
      ended: false,
      current: { name: 'Read', summary: '60.txt', status: 'running' },
    });
    expect(JSON.stringify(page)).not.toMatch(/private-\d|"type":"tool_use"|result-\d/);
    const older = readSessionTranscript(db, 's', { before: page.rows[0] });
    expect(older.rows.map((row) => row.id)).toEqual(['prompt-1', 'reply-1', 'prompt-2', 'reply-2']);
    expect(older.hasMore).toBe(false);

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

  test('keeps a queued prompt separate without cutting the active turn at its cursor', () => {
    put('first', 'user', 'Start');
    put('early', 'assistant', [tool(1)]);
    put('queued', 'user', 'Next', { status: 'enqueued' });
    put('late', 'assistant', [tool(2)]);
    const latest = readSessionTranscript(db, 's', {}, 1);
    expect(latest.rows.map((row) => row.id)).toEqual(['queued']);
    const older = readSessionTranscript(db, 's', { before: latest.rows[0] }, 1);
    expect(older.rows.map((row) => row.id)).toEqual(['early']);
    expect(older.rows[0].turn).toMatchObject({ tools: 2, ended: false });
    expect(
      readSessionTranscript(db, 's', { before: older.rows[0] }, 1).rows.map((row) => row.id)
    ).toEqual(['first']);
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
});
