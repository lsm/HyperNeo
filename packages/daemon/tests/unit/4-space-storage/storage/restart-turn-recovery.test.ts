import { beforeEach, describe, expect, test } from 'bun:test';
import { backfillSdkMessageColumns } from '../../../../src/storage/schema/m413-sdk-message-columns';
import {
  planRestartRecovery,
  type RestartRecoveryDeps,
  recoverRestartCutTurns,
} from '../../../../src/lib/agent/restart-turn-recovery';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import {
  restartRecoveryReads,
  SDKMessageRepository,
} from '../../../../src/storage/repositories/sdk-message-repository';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createTestSession } from '../../../helpers/database';
import { fillSdkMessageFixtureColumns } from '../../helpers/sdk-message-fixture-columns';

describe('planRestartRecovery', () => {
  const found = (unreadUuids: string[], workedAfter: boolean, activeUuids: string[] = []) => ({
    closed: false,
    evidence: { promptUuid: 'p', workedAfter, unreadUuids },
    activeUuids,
  });
  const resend = (...prompts: Array<[string, boolean]>) => ({
    kind: 'resend',
    sessionId: 's',
    prompts: prompts.map(([uuid, enqueueDelivery]) => ({ uuid, enqueueDelivery })),
  });
  test.each([
    [
      'no prompt',
      { closed: false, evidence: null, activeUuids: [] },
      { kind: 'skip', sessionId: 's', reason: 'no_prompt' },
    ],
    ['a prompt nothing answered', found([], false), resend(['p', true])],
    [
      'a prompt whose stale delivery is still queued',
      found([], false, ['p']),
      resend(['p', false]),
    ],
    [
      'a turn that had already worked',
      found([], true),
      { kind: 'continue', sessionId: 's', promptUuid: 'p' },
    ],
    [
      'every prompt no turn read, in order',
      found(['a', 'b', 'p'], false, ['b']),
      resend(['a', true], ['b', false], ['p', true]),
    ],
    ['an unread prompt behind a turn that worked', found(['p'], true), resend(['p', true])],
  ] as const)('%s', (_label, facts, expected) => {
    expect(planRestartRecovery('s', facts as never)).toEqual(expected as never);
  });
});

describe('recoverRestartCutTurns', () => {
  test('re-sends an unanswered prompt, notes a partial turn, and skips the rest', async () => {
    const calls: string[] = [];
    const deps: RestartRecoveryDeps = {
      readEvidence: (id) =>
        id === 'fresh'
          ? { promptUuid: 'p1', workedAfter: false, unreadUuids: [] }
          : id === 'busy'
            ? { promptUuid: 'p2', workedAfter: true, unreadUuids: [] }
            : null,
      isClosed: () => false,
      hasActiveDelivery: () => false,
      resend: async (id, uuid, enqueueDelivery) => {
        calls.push(`resend ${id} ${uuid} ${enqueueDelivery}`);
        return true;
      },
      sendNote: async (id, uuid) => {
        calls.push(`note ${id} ${uuid}`);
        return id !== 'busy';
      },
    };
    const plans = await recoverRestartCutTurns(['fresh', 'busy', 'empty'], deps);
    expect(calls).toEqual(['resend fresh p1 true', 'note busy p2']);
    expect(plans.map((plan) => [plan.kind, plan.resumed])).toEqual([
      ['resend', true],
      ['continue', false],
      ['skip', false],
    ]);
  });
});

describe('recoverRestartCutTurns for a closed session', () => {
  test.each([true, false])('sends it nothing (its turn had worked: %s)', async (workedAfter) => {
    const sent: string[] = [];
    const results = await recoverRestartCutTurns(['closed', 'open'], {
      isClosed: (id) => id === 'closed',
      readEvidence: () => ({ promptUuid: 'p', workedAfter, unreadUuids: [] }),
      hasActiveDelivery: () => false,
      resend: async (id) => sent.push(id) > 0,
      sendNote: async (id) => sent.push(id) > 0,
    });
    expect(sent).toEqual(['open']);
    expect(results[0]).toEqual({
      kind: 'skip',
      sessionId: 'closed',
      reason: 'closed',
      resumed: false,
    });
  });
});

describe('restart recovery reads', () => {
  let db: Database;
  let sdk: SDKMessageRepository;
  let sessions: SessionRepository;
  let id = 0;
  const row = (
    sessionId: string,
    type: string,
    at: string,
    message: unknown,
    extra: { uuid?: string; status?: string } = {}
  ) => {
    db.prepare(
      `INSERT INTO sdk_messages (id, session_id, message_type, message_subtype, sdk_message, timestamp, send_status, sdk_uuid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `m${++id}`,
      sessionId,
      type,
      (message as { subtype?: string }).subtype ?? null,
      JSON.stringify(message),
      at,
      extra.status ?? null,
      extra.uuid ?? null
    );
    fillSdkMessageFixtureColumns(db);
  };
  const prompt = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
  const toolResult = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] },
  };

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    sdk = new SDKMessageRepository(db);
    sessions = new SessionRepository(db);
    for (const sessionId of ['asked', 'working', 'idle', 'space-worker', 'cooling'])
      sessions.createSession(
        {
          ...createTestSession(sessionId),
          ...(sessionId === 'space-worker' ? { context: { spaceId: 'space-1' } } : {}),
          processingState: JSON.stringify(
            sessionId === 'idle'
              ? { status: 'idle' }
              : sessionId === 'cooling'
                ? { status: 'rate_limit_cooldown', messageId: 'x', retryAt: 1 }
                : { status: 'processing', messageId: 'x' }
          ),
        },
        { enforceWorkspaceOwnership: false }
      );
  });

  test('finds the cut-off prompt and whether the turn had already worked', () => {
    row('asked', 'user', '2026-10-11T01:00:00.000Z', prompt('old'), {
      uuid: 'u0',
      status: 'consumed',
    });
    row('asked', 'assistant', '2026-10-11T01:00:05.000Z', { type: 'assistant' });
    row('asked', 'user', '2026-10-11T02:00:00.000Z', prompt('new'), {
      uuid: 'u1',
      status: 'consumed',
    });
    row('working', 'user', '2026-10-11T03:00:00.000Z', prompt('go'), {
      uuid: 'u2',
      status: 'consumed',
    });
    row('working', 'assistant', '2026-10-11T03:00:05.000Z', { type: 'assistant' });
    row('working', 'user', '2026-10-11T03:00:06.000Z', toolResult, {
      uuid: 'u3',
      status: 'consumed',
    });
    row(
      'working',
      'user',
      '2026-10-11T03:00:07.000Z',
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'reminder' },
            { type: 'tool_result', tool_use_id: 't2', content: 'ok' },
          ],
        },
      },
      { uuid: 'u4', status: 'consumed' }
    );
    expect(sdk.readRestartRecoveryEvidence('asked')).toEqual({
      promptUuid: 'u1',
      workedAfter: false,
      unreadUuids: ['u1'],
    });
    expect(sdk.readRestartRecoveryEvidence('working')).toEqual({
      promptUuid: 'u2',
      workedAfter: true,
      unreadUuids: [],
    });
    expect(sdk.readRestartRecoveryEvidence('idle')).toBeNull();
    expect(sessions.listProcessingSessionIds().sort()).toEqual(['asked', 'working']);
  });

  test('restart recovery waits for projection evidence instead of resending a tool result', async () => {
    row('asked', 'user', '2026-10-23T00:00:00Z', prompt('retained request'), {
      uuid: 'request',
      status: 'consumed',
    });
    row('asked', 'user', '2026-10-23T00:00:01Z', toolResult, {
      uuid: 'tool-result',
      status: 'consumed',
    });
    db.exec(
      "UPDATE sdk_messages SET has_tool_result=NULL; DELETE FROM migration_markers WHERE key='sdk_message_columns_backfilled_v2'"
    );
    expect(sdk.readRestartRecoveryEvidence('asked')?.promptUuid).toBe('tool-result');
    let release = () => {};
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resent: string[] = [];
    const deps: RestartRecoveryDeps = {
      readEvidence: async () => {
        await ready;
        return sdk.readRestartRecoveryEvidence('asked');
      },
      isClosed: () => false,
      hasActiveDelivery: () => false,
      resend: async (_id: string, uuid: string) => {
        resent.push(uuid);
        return true;
      },
      sendNote: async () => false,
    };
    const recovery = recoverRestartCutTurns(['asked'], deps);
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(resent).toEqual([]);
      await backfillSdkMessageColumns(db, () => {});
      release();
      await recovery;
      expect(resent).toEqual(['request']);
      expect(sdk.getDeliveryContent('asked', 'tool-result')?.sendStatus).toBe('consumed');
    } finally {
      release();
      await recovery;
    }
  });

  const at = (second: number) => `2026-10-11T02:00:0${second}.000Z`;
  const hand = (uuid: string, second: number) =>
    row('asked', 'user', at(second), prompt(uuid), { uuid, status: 'consumed' });
  const start = (second: number, ...uuids: string[]) =>
    row('asked', 'system', at(second), {
      type: 'system',
      subtype: 'init',
      user_message_uuids: uuids,
    });
  const unread = () => sdk.readRestartRecoveryEvidence('asked')?.unreadUuids;

  test('finds every prompt behind the one the cut-off turn started with', () => {
    hand('head', 1);
    start(2, 'head');
    hand('one', 3);
    hand('two', 3);
    expect(unread()).toEqual(['one', 'two']);
  });

  test('a reply to an earlier prompt does not count the waiting prompts as read', () => {
    hand('head', 1);
    hand('one', 2);
    hand('two', 3);
    start(4, 'head');
    row('asked', 'assistant', at(5), { type: 'assistant' });
    expect(unread()).toEqual(['one', 'two']);
    start(6, 'one', 'two');
    expect(unread()).toEqual([]);
  });

  test('a prompt handed over mid-turn is read once the next tool step returns', () => {
    hand('head', 1);
    start(2, 'head');
    hand('later', 3);
    row('asked', 'assistant', at(4), { type: 'assistant' });
    expect(unread()).toEqual(['later']);
    row('asked', 'user', at(5), toolResult, { uuid: 'tool', status: 'consumed' });
    expect(unread()).toEqual([]);
  });

  test.each([
    ['a note the SDK wrote itself', { isSynthetic: true }],
    ['a replayed command output', { isReplay: true }],
  ])('%s is never taken for a prompt', (_label, flags) => {
    hand('head', 1);
    start(2, 'head');
    row('asked', 'assistant', at(3), { type: 'assistant' });
    row(
      'asked',
      'user',
      at(4),
      { ...prompt('injected'), ...flags },
      {
        uuid: 'injected',
        status: 'consumed',
      }
    );
    expect(sdk.readRestartRecoveryEvidence('asked')).toEqual({
      promptUuid: 'head',
      workedAfter: true,
      unreadUuids: [],
    });
  });

  test('a long chat does not slow the search for unread prompts', async () => {
    hand('head', 1);
    start(2, 'head');
    hand('waiting', 3);
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)
      INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, send_status,
        sdk_uuid, has_tool_result, is_replay, is_synthetic)
      SELECT 'old' || i, 'asked', 'user', '{}',
        strftime('%Y-%m-%dT%H:%M:%fZ', '2026-09-01', '+' || i || ' seconds'),
        'consumed', 'old' || i, i % 2, 0, 0 FROM n;
      ANALYZE;
      DELETE FROM sqlite_stat1 WHERE tbl = 'sdk_messages';
      INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES
        ('sdk_messages', 'idx_sdk_messages_restart_prompt', '90000 12 12 12 12 12 1 1 1'),
        ('sdk_messages', 'idx_sdk_messages_send_status_timestamp', '1300000 330 330 1'),
        ('sdk_messages', 'idx_sdk_messages_session_visible', '1300000 330 200 1 1 1 1 1'),
        ('sdk_messages', 'idx_sdk_messages_session_window', '1300000 330 200 1 1 1 1 1 1 1 1');
      ANALYZE sqlite_schema`);
    const gateway = new DbGateway(':memory:', db);
    const began = performance.now();
    const found = await gateway.call(restartRecoveryReads, 'readRestartRecoveryEvidence', 'asked');
    const spent = performance.now() - began;
    await gateway.close();
    expect(found?.unreadUuids).toEqual(['waiting']);
    expect(spent).toBeLessThan(250);
  });

  test('a system prompt the daemon delivered is still resent', () => {
    hand('head', 1);
    start(2, 'head');
    row(
      'asked',
      'user',
      at(3),
      { ...prompt('wake'), isSynthetic: true },
      {
        uuid: 'wake',
        status: 'consumed',
      }
    );
    db.exec("UPDATE sdk_messages SET origin = 'system' WHERE sdk_uuid = 'wake'");
    expect(unread()).toEqual(['wake']);
  });

  test('a stopped prompt is not sent again after a later turn started', () => {
    hand('stopped', 1);
    hand('next', 2);
    start(3, 'next');
    expect(unread()).toEqual([]);
  });

  test('the cut-off prompt reopens for delivery through the shared retry transition', () => {
    row('asked', 'user', '2026-10-11T02:00:00.000Z', prompt('new'), {
      uuid: 'u1',
      status: 'consumed',
    });
    expect(sdk.markDeliveryRetryableByUuid('asked', 'u1')).not.toBeNull();
    expect(sdk.getDeliveryContent('asked', 'u1')?.sendStatus).toBe('enqueued');
  });

  test('a cooldown cut off by the restart resumes once, at its retry time', () => {
    expect(sessions.markRestartInterruptedTurns()).toBe(4);
    expect(sessions.listRestartCooldownResumes()).toEqual([{ sessionId: 'cooling', resumeAt: 1 }]);
    expect(sessions.takeRestartCooldownResume('cooling')).toBe(true);
    expect(sessions.takeRestartCooldownResume('cooling')).toBe(false);
    expect(sessions.listRestartCooldownResumes()).toEqual([]);
    expect(JSON.parse(sessions.getSession('cooling')?.processingState ?? '{}')).toEqual({
      status: 'interrupted',
      reason: 'restart',
      messageId: 'x',
    });
  });

  test('stopping a session the restart left waiting drops its resume', () => {
    expect(sessions.markRestartInterruptedTurns()).toBe(4);
    expect(sessions.clearRestartResume('cooling')).toBe(true);
    expect(sessions.clearRestartResume('cooling')).toBe(false);
    expect(sessions.listRestartCooldownResumes()).toEqual([]);
    expect(sessions.takeRestartCooldownResume('cooling')).toBe(false);
    expect(JSON.parse(sessions.getSession('cooling')?.processingState ?? '{}')).toEqual({
      status: 'interrupted',
    });
  });

  test('stop retires a restart marker left after a timer claim', () => {
    expect(sessions.markRestartInterruptedTurns()).toBe(4);
    expect(sessions.takeRestartCooldownResume('cooling')).toBe(true);
    expect(sessions.clearRestartResume('cooling')).toBe(true);
    expect(sessions.takeRestartCooldownResume('cooling')).toBe(false);
    expect(JSON.parse(sessions.getSession('cooling')?.processingState ?? '{}')).toEqual({
      status: 'interrupted',
    });
  });

  test('archived sessions are not resumed', () => {
    sessions.updateSession('asked', { status: 'archived' });
    expect(sessions.listProcessingSessionIds()).toEqual(['working']);
  });
});
