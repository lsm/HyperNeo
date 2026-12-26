import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  createCopilotDesktopAdapter,
  type CopilotDesktopSession,
} from '../../../../src/lib/drivers/copilot-desktop-adapter.ts';

import * as observations from '../../../../src/lib/drivers/copilot-observations.ts';

const session: CopilotDesktopSession = {
  id: 'session-1',
  workspaceId: 'workspace-1',
  title: 'Desktop work',
  project: 'Example',
  folder: '/projects/example',
  directory: '/worktrees/example',
  updatedAt: '2026-11-19T12:00:00.000Z',
  running: 1,
  interrupted: 0,
  archived: 0,
};
const query = { includeClosed: false, limit: 20 };

describe('createCopilotDesktopAdapter', () => {
  test('discovers Desktop work with its own identity and workspace link', async () => {
    const adapter = createCopilotDesktopAdapter(async () => [session], 'host', '/home');
    const groups = await adapter.find(query);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      place: { name: 'Example', folder: '/projects/example' },
      openCount: 1,
      work: [
        {
          ref: { id: 'session-1', adapter: 'copilot-cli' },
          execution: { directory: '/worktrees/example', machine: 'host' },
          link: 'ghapp://sessions/workspace-1',
          status: 'running',
        },
      ],
    });
  });

  test('passes an exact session ID for status and reports persisted interruption', async () => {
    const read = vi.fn(async () => [{ ...session, running: 0, interrupted: 1 }]);
    const adapter = createCopilotDesktopAdapter(read, 'host', '/home');
    const ref = { adapter: 'copilot-cli', id: 'session-1' };
    await expect(adapter.status?.(ref)).resolves.toMatchObject({
      ok: true,
      value: { ref, status: 'stopped' },
    });
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith({ includeClosed: true, limit: 1 }, ref.id);
  });

  test('skips the Desktop database for a Space-scoped search', async () => {
    const read = vi.fn(async () => [session]);
    const adapter = createCopilotDesktopAdapter(read, 'host', '/home');
    expect(await adapter.find({ ...query, location: 'space:unrelated' })).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  test('pages history only for sessions recorded by Desktop', async () => {
    const home = mkdtempSync(join(tmpdir(), 'copilot-desktop-history-'));
    try {
      const directory = join(home, '.copilot', 'session-state', session.id);
      mkdirSync(directory, { recursive: true });
      const log = [
        { type: 'user.message', data: { messageId: 'one', content: 'MARKER\nInput' } },
        { type: 'assistant.message', data: { messageId: 'two', content: 'Reply' } },
      ].map((event) => JSON.stringify({ ...event, timestamp: session.updatedAt }));
      writeFileSync(join(directory, 'events.jsonl'), log.join('\n') + '\n');
      const adapter = createCopilotDesktopAdapter(
        async (_query, id) => (id === session.id ? [session] : []),
        'host',
        home
      );
      const latest = await adapter.readTurns?.(session.id, undefined, 0, 0);
      expect(latest?.turns).toMatchObject([{ role: 'assistant', text: 'Reply' }]);
      expect(latest?.nextCursor).toBeDefined();
      const older = await adapter.readTurns?.(session.id, undefined, 0, 0, latest?.nextCursor);
      expect(older?.turns).toMatchObject([{ role: 'user', text: 'MARKER\nInput' }]);
      await expect(adapter.readInput?.(session.id, 'MARKER')).resolves.toMatchObject({
        messageId: 'user:one',
      });
      await expect(adapter.readTurns?.('unowned', undefined, 0, 0)).resolves.toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('shares the status projection until the journal changes and attributes each receipt', async () => {
    const home = mkdtempSync(join(tmpdir(), 'copilot-desktop-cache-'));
    const readJournal = vi.spyOn(observations, 'readCopilotJournal');
    try {
      const directory = join(home, '.copilot', 'session-state', session.id);
      mkdirSync(directory, { recursive: true });
      const file = join(directory, 'events.jsonl');
      const event = (type: string, data: object) =>
        JSON.stringify({ type, data, timestamp: session.updatedAt }) + '\n';
      writeFileSync(
        file,
        event('user.message', { messageId: 'kickoff', content: 'Prepare release' }) +
          event('tool.execution_start', {
            toolName: 'ask_user',
            toolCallId: 'question',
            arguments: { question: 'Which destination?' },
          })
      );
      const adapter = createCopilotDesktopAdapter(async () => [session], 'host', home);
      const ref = { adapter: 'copilot-cli', id: session.id };
      const receipt = { executionId: session.id, inputId: 'kickoff' };
      expect(await adapter.sessions?.()).toMatchObject([{ status: 'needs_you' }]);
      await expect(adapter.status?.(ref, 0, receipt)).resolves.toMatchObject({
        ok: true,
        value: {
          status: 'needs_you',
          inputEvidence: { receipt, state: 'observed' },
          recentInputs: [{ inputId: 'kickoff', human: false }],
        },
      });
      await expect(adapter.status?.(ref, 0)).resolves.toMatchObject({
        ok: true,
        value: { status: 'needs_you', recentInputs: [{ inputId: 'kickoff', human: true }] },
      });
      expect(readJournal).toHaveBeenCalledTimes(1);

      appendFileSync(file, event('tool.execution_complete', { toolCallId: 'question' }));
      await expect(adapter.status?.(ref)).resolves.toMatchObject({
        ok: true,
        value: { status: 'running' },
      });
      expect(await adapter.sessions?.()).toMatchObject([{ status: 'running' }]);
      expect(readJournal).toHaveBeenCalledTimes(2);
    } finally {
      readJournal.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('reports every Desktop session with its local flags for the work session sync', async () => {
    const read = vi.fn(async () => [
      session,
      { ...session, id: 'session-2', running: 0, interrupted: 1 },
      { ...session, id: 'session-3', running: 0, archived: 1 },
      { ...session, id: 'session-4', folder: 'relative' },
    ]);
    const adapter = createCopilotDesktopAdapter(read, 'host', '/home');
    const lastActivityAt = Date.parse(session.updatedAt);
    expect(await adapter.sessions?.()).toEqual([
      { id: 'session-1', name: 'Desktop work', status: 'running', archived: false, lastActivityAt },
      { id: 'session-2', name: 'Desktop work', status: 'stopped', archived: false, lastActivityAt },
      { id: 'session-3', name: 'Desktop work', status: 'done', archived: true, lastActivityAt },
    ]);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ includeClosed: true }));
  });
});
