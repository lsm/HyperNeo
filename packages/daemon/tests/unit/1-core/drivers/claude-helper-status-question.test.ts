import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type ClaudeDesktopAdapterDeps,
  claudeTranscriptPath,
} from '../../../../src/lib/drivers/claude-desktop-adapter';
import { createClaudeInboxDriver } from '../../../../src/lib/drivers/claude-inbox-driver';
import type {
  ClaudeInboxFrameEvent,
  ClaudeInboxSubmission,
} from '../../../../src/lib/drivers/claude-inbox';
import {
  desktopHelperTitle,
  runClaudeRemoteControlEnsure,
} from '../../../../src/lib/drivers/claude-remote-control';
import type { WorkCallContext } from '../../../../src/lib/drivers/types';
import turns from '../../../fixtures/claude-remote-control-native/turns.json';

const HELPER = '5f2f7b16-6f0c-4c53-9d4b-0d0c1f4f7a10';
const target = { sessionId: 'local_probe', title: 'Fix the parser' };
const link = 'https://claude.ai/code/session_Probe1';
const tap: WorkCallContext = { from: 'chat', caller: { source: 'rpc' } };
const neo: WorkCallContext = { from: 'session:neo', caller: { source: 'internal' } };

describe('asking the Desktop helper for the Remote Control state', () => {
  let dir: string;
  let transcript: string;
  let driver: ReturnType<typeof createClaudeInboxDriver>;
  let deps: ClaudeDesktopAdapterDeps;
  let extraProcesses: number;
  let waited: number;
  let replies: string[];
  let trackedIds: string[];
  let previous: string | undefined;
  let endTurn: boolean;
  let emit: (event: ClaudeInboxFrameEvent) => void;

  const answer = ({ inputId, text }: ClaudeInboxSubmission) => {
    const [input, call, result, end] = turns.on.rows;
    const origin = { kind: 'peer', msg_id: inputId, body: text };
    appendFileSync(
      transcript,
      [{ ...input, uuid: inputId, origin }, call, result, ...(endTurn ? [end] : [])]
        .map((row) => `${JSON.stringify(row)}\n`)
        .join('')
    );
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-helper-question-'));
    const scope = join(dir, 'desktop/acct/scope');
    const registrations = join(dir, 'registrations');
    mkdirSync(scope, { recursive: true });
    mkdirSync(registrations);
    const helper = {
      sessionId: 'local_helper',
      cliSessionId: HELPER,
      title: desktopHelperTitle(HELPER),
      cwd: dir,
      permissionMode: 'auto',
      lastActivityAt: 0,
    };
    const worker = {
      ...target,
      cliSessionId: 'worker',
      bridgeSessionIds: ['session_Probe1'],
      lastActivityAt: 0,
    };
    for (const record of [helper, worker])
      writeFileSync(join(scope, `${record.sessionId}.json`), JSON.stringify(record));
    writeFileSync(
      join(registrations, '456.json'),
      JSON.stringify({
        sessionId: HELPER,
        pid: 456,
        procStart: 'Thu Oct 15 15:18:31 2026',
        entrypoint: 'claude-desktop',
        version: '2.1.341',
        messagingSocketPath: '/tmp/cc-socks/456.sock',
        peerProtocol: 1,
        peerFeatures: ['notify_idle'],
      })
    );
    const projectsDir = join(dir, 'projects');
    transcript = claudeTranscriptPath(projectsDir, helper)!;
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '');
    extraProcesses = 0;
    waited = 0;
    replies = [];
    trackedIds = [];
    previous = undefined;
    endTurn = true;
    const live = [
      { sessionId: HELPER, pid: 456, owner: 'desktop', status: 'idle', name: helper.title },
      { sessionId: 'worker', pid: 457, owner: 'desktop', status: 'idle' },
    ] as const;
    const routes = new Map<string, string>();
    driver = createClaudeInboxDriver({
      name: 'abc123',
      routes: {
        record: async (id, returnTo) => void routes.set(id, returnTo),
        returnTo: (id) => routes.get(id) ?? null,
        inboxDirs: () => [],
      },
      registrationsDir: registrations,
      liveSessions: async () => live,
      hasSession: (id) => id === 'neo',
      hasRemoteDaemon: () => false,
      handoff: async ({ to }) => {
        replies.push(to);
        return { kind: 'enqueued', id: 'entry' };
      },
      forwardRemote: async () => {
        throw new Error('No remote daemon');
      },
      onError: (error) => {
        throw error;
      },
      open: async (_directory, _name, onEvent) => {
        emit = onEvent;
        return {
          path: '/tmp/fake.sock',
          write: async (_target, submission, tracked) => {
            if (tracked) trackedIds.push(submission.messageId);
            if (submission.text !== previous) answer(submission);
            previous = submission.text;
            return { written: true };
          },
          close: async () => {},
        };
      },
    });
    deps = {
      sessionsDir: join(dir, 'desktop'),
      projectsDir,
      homeDir: dir,
      helperDir: join(dir, 'helper'),
      liveSessions: async () => live,
      sendInbox: driver.send,
      now: () => 0,
      sleep: async (ms) => void (waited += ms),
      folderExists: () => true,
      spawn: () => {
        extraProcesses++;
        throw new Error('An extra claude process was started');
      },
    } as Partial<ClaudeDesktopAdapterDeps> as ClaudeDesktopAdapterDeps;
  });

  afterEach(async () => {
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const follow = (context: WorkCallContext) =>
    runClaudeRemoteControlEnsure(target, deps, new Map(), context);

  test.each([
    ['a person', tap],
    ['a session', neo],
  ])('answers %s who asks twice in a row, at once and with no extra process', async (_, from) => {
    for (const _ask of ['first', 'repeat'])
      expect(await follow(from)).toEqual({ state: 'on', url: link, delivered: false });
    expect(extraProcesses).toBe(0);
    expect(waited).toBeLessThan(1_000);
  });

  test('answers on as soon as the native result lands, before the helper ends its turn', async () => {
    endTurn = false;
    expect(await follow(neo)).toEqual({ state: 'on', url: link, delivered: false });
  });

  test('sends no later helper message to a session that only opened a link', async () => {
    await follow(neo);
    emit({
      kind: 'reply',
      messageId: crypto.randomUUID(),
      from: 'uds:/tmp/cc-socks/456.sock',
      content: 'Remote Control is on.',
    });
    await driver.close();
    expect(replies).toEqual([]);
  });

  test('keeps the reply route of an earlier message to the helper', async () => {
    await driver.send(HELPER, 'Please archive a session', neo, 'prompting');
    await follow(tap);
    expect(trackedIds).toHaveLength(1);
    for (const messageId of trackedIds)
      emit({ kind: 'receipt', sessionId: HELPER, messageId, status: 'held' });
    emit({
      kind: 'reply',
      messageId: crypto.randomUUID(),
      from: 'uds:/tmp/cc-socks/456.sock',
      content: 'Archived.',
    });
    await driver.close();
    expect(replies).toEqual(['session:neo', 'session:neo']);
  });
});
