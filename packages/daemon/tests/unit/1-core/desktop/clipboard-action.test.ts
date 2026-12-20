import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NeoQuestionAction } from '@hyperneo/shared/types/neo-ask';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createNeoWorkerQuestionWriter } from '../../../../src/lib/neo/question-operations.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const host = vi.hoisted(() => ({
  calls: [] as { tool: string; arguments: unknown }[],
  bundle: 'com.google.Chrome',
  status: { change_count: 9, byte_length: 31, type: 'text' } as unknown,
}));
vi.mock('../../../../src/lib/desktop/call-audit.ts', () => ({
  dispatchAuditedDesktopCall: async (
    _dir: string,
    request: { tool: string; arguments: unknown }
  ) => {
    host.calls.push(request);
    return {
      decision: 'allowed',
      reason: null,
      dispatched: true,
      bundle_id: host.bundle,
      structuredContent: host.status,
    };
  },
}));

const { WorkerActionSchema, prepareWorkerAction, readWorkerActionSnapshot } = await import(
  '../../../../src/lib/desktop/worker-action.ts'
);

const app = 'com.google.Chrome';
const clear = {
  kind: 'clipboard',
  app,
  summary: 'Clear before copying the code',
  call: { tool: 'clipboard_clear', args: { pid: 42, secret_copy: true } },
} as const;
const save = {
  kind: 'clipboard',
  app,
  summary: 'Save the recovery codes to my documents folder',
  call: { tool: 'clipboard_save', args: { pid: 42, filename: 'codes.txt' } },
} as const;

let workDir: string;
const scope = () => ({
  todo: {
    id: 'todo',
    worker: 'worker',
    title: 'Copy',
    named: null,
    apps: JSON.stringify([{ bundleId: app }]),
    askApps: JSON.stringify([{ bundleId: app, seen: 'all' }]),
    active: 1,
  },
  workDir,
  liveTodos: ['todo'],
  dataDir: workDir,
  humanPays: false,
  recordAudit: async () => {},
  recordPaymentSeen: async () => {},
});

beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'clipboard-action-')));
  host.calls = [];
  host.bundle = app;
  host.status = { change_count: 9, byte_length: 31, type: 'text' };
});
afterEach(() => rmSync(workDir, { recursive: true, force: true }));

describe('WorkerActionSchema', () => {
  test('accepts only secret-copy clear and named save as clipboard actions', () => {
    expect(WorkerActionSchema.safeParse(clear).success).toBe(true);
    expect(WorkerActionSchema.safeParse(save).success).toBe(true);
    for (const call of [
      { tool: 'clipboard_clear', args: { pid: 42 } },
      { tool: 'clipboard_clear', args: { pid: 42, secret_copy: false } },
      { tool: 'clipboard_save', args: { pid: 42, filename: '../escape.txt' } },
      { tool: 'clipboard_save', args: { pid: 42, filename: '..' } },
      { tool: 'clipboard_save', args: { pid: 42, filename: 'a.txt', path: '/tmp' } },
      { tool: 'clipboard_status', args: { pid: 42 } },
      { tool: 'click', args: { pid: 42, window_id: 7, x: 1, y: 2 } },
    ])
      expect(WorkerActionSchema.safeParse({ ...clear, call }).success).toBe(false);
  });

  test('refuses clipboard tools disguised as window actions', () => {
    for (const kind of ['send', 'account', 'delete', 'payment'])
      expect(WorkerActionSchema.safeParse({ ...save, kind }).success).toBe(false);
  });
});

describe('readWorkerActionSnapshot', () => {
  test('reads clipboard status for the PID and records facts, not worker text', async () => {
    const read = await readWorkerActionSnapshot(clear as NeoQuestionAction, scope());
    expect(host.calls.map(({ tool, arguments: args }) => [tool, args])).toEqual([
      ['clipboard_status', { pid: 42 }],
    ]);
    expect(read).toMatchObject({
      snapshot: { bundle: app, change_count: 9, type: 'text', byte_length: 31 },
    });
    expect(JSON.stringify(read)).not.toContain('Clear before copying');
  });

  test('stores the new file in the canonical task workspace for save', async () => {
    const read = await readWorkerActionSnapshot(save as NeoQuestionAction, scope());
    expect(read).toMatchObject({ snapshot: { file: join(workDir, 'codes.txt') } });
  });

  test('refuses an existing file, another app and an unreadable status', async () => {
    writeFileSync(join(workDir, 'codes.txt'), 'old');
    expect(await readWorkerActionSnapshot(save as NeoQuestionAction, scope())).toBe(
      'destination_exists'
    );
    host.bundle = 'com.example.Other';
    expect(await readWorkerActionSnapshot(clear as NeoQuestionAction, scope())).toBe(
      'target_unverified'
    );
    host.bundle = app;
    host.status = { contents: 'secret' };
    expect(await readWorkerActionSnapshot(clear as NeoQuestionAction, scope())).toBe(
      'clipboard_unavailable'
    );
  });
});

describe('prepareWorkerAction', () => {
  const snapshot = { bundle: app, change_count: 9, type: 'text' as const, byte_length: 31 };
  const prepare = (action: object) =>
    prepareWorkerAction(action as NeoQuestionAction, 'card', Date.now() + 600000, async () =>
      scope()
    );

  test('rejects an expired approval before reading the desktop', async () => {
    const read = vi.fn(async () => scope());
    const result = await prepareWorkerAction({ ...clear, snapshot }, 'card', Date.now(), read);
    expect(result).toEqual({ refused: 'approval_expired' });
    expect(read).not.toHaveBeenCalled();
  });

  test('sends the approved call with the count and file the card showed', async () => {
    const file = join(realpathSync(workDir), 'codes.txt');
    for (const [action, destination] of [
      [{ ...clear, snapshot }, undefined],
      [{ ...save, snapshot: { ...snapshot, file } }, file],
    ] as const) {
      host.calls.length = 0;
      const prepared = await prepare(action);
      if (!prepared.perform) throw new Error(JSON.stringify(prepared));
      await prepared.perform();
      expect(host.calls.at(-1)).toMatchObject({
        tool: action.call.tool,
        arguments: action.call.args,
        approvedCard: 'card',
        expectedChangeCount: 9,
        destination,
      });
    }
  });

  test('spends a card whose count or file no longer matches', async () => {
    host.calls.length = 0;
    expect(await prepare({ ...clear, snapshot: { ...snapshot, change_count: 8 } })).toEqual({
      refused: 'clipboard_changed',
    });
    expect(
      await prepare({ ...save, snapshot: { ...snapshot, file: join(workDir, 'elsewhere.txt') } })
    ).toEqual({ refused: 'target_changed' });
    expect(host.calls.map(({ tool }) => tool)).toEqual(['clipboard_status', 'clipboard_status']);
  });
});

describe('createNeoWorkerQuestionWriter', () => {
  test('builds the clipboard card from stored facts', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    store.openMatter({
      id: 'ask',
      sessionId: 'neo',
      projectId: null,
      originMessageId: null,
      title: 'Copy',
      request: 'Copy',
      createdAt: 1,
    });
    const todo = store.addTodo(
      'todo',
      'ask',
      { title: 'Copy', doneWhen: 'Done', check: null, instruction: null, named: null },
      1
    );
    const ref = { adapter: 'hyperneo', id: 'worker' };
    sessions.bind(todo.id, ref, 2);
    store.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
    const file = join(workDir, 'codes.txt');
    const write = createNeoWorkerQuestionWriter(
      store,
      sessions,
      () => 'en',
      async (source) => ({ ...source, name: 'W', label: 'W', provider: 'Test', link: null }),
      undefined,
      undefined,
      false,
      undefined,
      { bundle: app, change_count: 9, type: 'text', byte_length: 31, file }
    );
    const written = await write(ref, {
      todoId: 'todo',
      kind: 'question',
      title: 'Approve save',
      options: ['Approve', 'Decline'],
      language: 'en',
      report: 'Save it',
      action: save,
    });
    expect(written).toMatchObject({ ok: true });
    const [question] = store.listQuestions('ask');
    expect(question.text).toBe(
      [
        'Save and clear clipboard',
        'The clipboard holds text, 31 bytes.',
        `Save it to the new file ${file}, then clear the clipboard. The worker can read this file.`,
        `Task app: ${app} (not proof of who wrote the contents)`,
      ].join('\n')
    );
    expect(question.text).not.toContain('documents folder');
    expect(question.options).toEqual(['Approve', "Don't approve"]);
  });
});
