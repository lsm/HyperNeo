import { createPairWaits } from '../../../../src/lib/pairing/pair-waits';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATION_NAMES } from '@hyperneo/shared/types/operation-names';
import { getDataDir } from '../../../../src/lib/data-dir';
import { readClaudeDesktopRecords } from '../../../../src/lib/drivers/claude-desktop-adapter';
import { parseMailboxEntry } from '../../../../src/lib/mailbox/entry';
import { createSendMessageOperation } from '../../../../src/lib/messaging/message-send';
import { startSessionDoor } from '../../../../src/lib/messaging/session-door';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import { createPairingLimiter } from '../../../../src/lib/pairing/pairing-limiter';
import { createDevicePairingOperations } from '../../../../src/lib/pairing/pairing-operations';
import { createBuildOperation } from '../../../../src/lib/system/build-operation';
import { DevicePairingRepository } from '../../../../src/storage/repositories/device-pairing-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db';

function post(socketPath: string, body: unknown): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const call = request({ socketPath, path: '/', method: 'POST' }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        })
      );
    });
    call.on('error', reject);
    call.end(JSON.stringify(body));
  });
}

const send = (content: string, extra: Record<string, unknown> = {}) => ({
  sessionId: 'neo-root',
  message: { type: 'user', message: { content }, parent_tool_use_id: null, ...extra },
});

const authenticated = async () => ({ deviceId: 'local-tools', kind: 'human' as const });

describe('the session door', () => {
  let mailbox: MailboxTestDb;
  let dir: string;
  let door: Awaited<ReturnType<typeof startSessionDoor>>;
  beforeEach(async () => {
    mailbox = createMailboxTestDb();
    dir = mkdtempSync(join(tmpdir(), 'door-'));
    const registry = createOperationRegistry([
      createSendMessageOperation(mailbox.jobQueue, () => 'active'),
      createBuildOperation(() => mailbox.db.prepare('SELECT 1').get()),
    ]);
    const cache = new Map();
    door = await startSessionDoor(
      () => registry,
      authenticated,
      join(dir, 'door.sock'),
      () => readClaudeDesktopRecords(dir, cache)
    );
  });
  afterEach(async () => {
    await door.close();
    rmSync(dir, { recursive: true, force: true });
    mailbox.close();
  });

  test('build reports exactly six public fields over the real socket', async () => {
    mkdirSync(getDataDir(), { recursive: true });
    const reply = await post(door.path, { sender: 'worker-1', name: 'system.build', input: {} });
    expect(structuredClone(reply)).toMatchObject({
      status: 200,
      body: {
        kind: 'completed',
        value: {
          commit: expect.any(String),
          version: expect.any(String),
          pid: process.pid,
          startedAt: expect.any(Number),
          uptime: expect.any(Number),
          health: 'ok',
        },
      },
    });
    const value = (reply.body as { value: Record<string, unknown> }).value;
    expect(Object.keys(value).sort()).toEqual([
      'commit',
      'health',
      'pid',
      'startedAt',
      'uptime',
      'version',
    ]);
    expect(value.startedAt).toBeLessThanOrEqual(Date.now());
    expect(value.uptime).toBeGreaterThanOrEqual(0);
    expect(mailbox.rows()).toEqual([]);
  });

  test('the socket is owner-only before chmod and startup restores the ambient umask', async () => {
    const path = join(dir, 'creation.sock');
    const emit = Server.prototype.emit;
    const modes: number[] = [];
    const observer = spyOn(Server.prototype, 'emit').mockImplementation(function (
      this: Server,
      event: string | symbol,
      ...args: unknown[]
    ) {
      if (event === 'listening' && this.address() === path) modes.push(statSync(path).mode & 0o777);
      return emit.call(this, event, ...args);
    });
    const previous = process.umask(0o022);
    let created: Awaited<ReturnType<typeof startSessionDoor>> | undefined;
    try {
      created = await startSessionDoor(() => createOperationRegistry([]), authenticated, path);
      expect(modes).toEqual([0o600]);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(process.umask()).toBe(0o022);
    } finally {
      process.umask(previous);
      observer.mockRestore();
      await created?.close();
    }
  });

  test('failed socket startup restores the ambient umask', async () => {
    const previous = process.umask(0o027);
    try {
      await expect(
        startSessionDoor(
          () => createOperationRegistry([]),
          authenticated,
          join(dir, 'absent', 'door.sock')
        )
      ).rejects.toThrow(/listen/);
      expect(process.umask()).toBe(0o027);
    } finally {
      process.umask(previous);
    }
  });

  test('both device diagnostic reads answer over the socket without a paired device', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const repo = new DevicePairingRepository(db);
    const door = await startSessionDoor(
      () =>
        createOperationRegistry(
          createDevicePairingOperations({
            waits: createPairWaits(),
            repo: () => repo,
            limiter: createPairingLimiter(),
            now: () => 1_000_000,
            revoked: () => {},
          })
        ),
      authenticated,
      join(dir, 'diagnostics.sock')
    );
    try {
      for (const name of ['device.unpaired.list', 'device.would_refuse.list']) {
        expect(await post(door.path, { sender: 'worker-1', name, input: {} })).toMatchObject({
          status: 200,
          body: { kind: 'completed', value: { ok: true } },
        });
      }
    } finally {
      await door.close();
      db.close();
    }
  });

  test('every other registered operation is rejected by the socket allowlist', async () => {
    const allowed = new Set([
      'message.send',
      'neo.question.get',
      'system.build',
      'system.codex.setup',
      'system.restart.reserve',
      'device.pair.create',
      'device.pair.pending',
      'device.pair.cancel',
      'device.pair.approve',
      'device.pair.join.approve',
      'device.pair.join.pending',
      'device.pair.terminal_approval.get',
      'device.pair.terminal_approval.set',
      'device.pair.reset_lockout',
      'device.setup.link',
      'device.list',
      'device.revoke',
      'device.reset_human',
      'device.unpaired.list',
      'device.would_refuse.list',
      'usage.query',
    ]);
    for (const name of [...OPERATION_NAMES, 'system.health', 'unknown.operation']) {
      if (allowed.has(name)) continue;
      expect(await post(door.path, { sender: 'worker-1', name, input: {} })).toMatchObject({
        status: 400,
        body: { error: expect.stringMatching(/^not_allowed/) },
      });
    }
  });

  test('the result schema rejects extra fields and health failure reveals no error details', async () => {
    const operation = createBuildOperation(() => {
      throw new Error('SYNTHETIC_PRIVATE_PATH');
    });
    const door = await startSessionDoor(
      () => createOperationRegistry([operation]),
      authenticated,
      join(dir, 'failed.sock')
    );
    try {
      const reply = await post(door.path, { sender: 'worker-1', name: 'system.build', input: {} });
      expect(reply).toMatchObject({ body: { kind: 'completed', value: { health: 'fail' } } });
      const value = (reply.body as { value: Record<string, unknown> }).value;
      expect(Object.keys(value).sort()).toEqual([
        'commit',
        'health',
        'pid',
        'startedAt',
        'uptime',
        'version',
      ]);
      expect(JSON.stringify(reply)).not.toContain('SYNTHETIC_PRIVATE_PATH');
      expect(operation.resultSchema.safeParse({ ...value, env: 'SYNTHETIC' }).success).toBe(false);
    } finally {
      await door.close();
    }
  });

  test('a CLI send arrives as the calling session, never as the human', async () => {
    const reply = await post(door.path, {
      sender: 'codex-desktop:thread-9',
      name: 'message.send',
      input: { ...send('Tests pass.'), from: 'chat' },
    });
    expect(reply).toMatchObject({ status: 200, body: { value: { kind: 'accepted' } } });
    const entry = parseMailboxEntry(JSON.parse(mailbox.rows()[0].payload));
    expect(entry?.origin).toBe('session:codex-desktop%3Athread-9');
    expect(entry?.message.inputKind).toBe('task');
    expect(entry?.message.message.content).toContain(
      '<session-message from-session="codex-desktop:thread-9" origin="session">'
    );
  });

  const cliSessionId = '00000000-0000-4000-8000-000000000001';
  const cliSender = `claude-code:${cliSessionId}`;
  test.each([
    ['unique', ['local_desktop'], 'claude-desktop:local_desktop'],
    ['unmatched', [], cliSender],
    ['ambiguous', ['local_first', 'local_second'], cliSender],
  ])(
    'a Claude CLI sender with %s Desktop records has the expected origin',
    async (_, ids, sender) => {
      const scope = join(dir, 'account', 'scope');
      mkdirSync(scope, { recursive: true });
      for (const sessionId of ids) {
        writeFileSync(
          join(scope, `${sessionId}.json`),
          JSON.stringify({ sessionId, cliSessionId })
        );
      }
      writeFileSync(
        join(scope, 'local_invalid.json'),
        JSON.stringify({ sessionId: 'invalid', cliSessionId })
      );
      writeFileSync(
        join(scope, 'local_other.json'),
        JSON.stringify({
          sessionId: 'local_other',
          cliSessionId: '00000000-0000-4000-8000-000000000002',
        })
      );

      expect(
        await post(door.path, { sender: cliSender, name: 'message.send', input: send('Hello') })
      ).toMatchObject({ status: 200, body: { value: { kind: 'accepted' } } });
      const entry = parseMailboxEntry(JSON.parse(mailbox.rows()[0].payload));
      expect(entry?.origin).toBe(`session:${encodeURIComponent(sender)}`);
      expect(entry?.message.message.content).toContain(`<session-message from-session="${sender}"`);
    }
  );

  test('an oversized request explains the transport limit and file path', async () => {
    expect(
      await post(door.path, {
        sender: 'worker-1',
        name: 'message.send',
        input: { to: 'neo-root', text: 'x'.repeat(256 * 1024) },
      })
    ).toMatchObject({ status: 413, body: { error: expect.stringContaining('256 KiB') } });
    expect(mailbox.rows()).toHaveLength(0);
  });

  test('a second daemon on the same data dir leaves the live door alone', async () => {
    await expect(
      startSessionDoor(() => createOperationRegistry([]), authenticated, door.path)
    ).rejects.toThrow(/another daemon already serves/);
    expect(
      await post(door.path, { sender: 'worker-1', name: 'message.send', input: send('still here') })
    ).toMatchObject({ status: 200, body: { value: { kind: 'accepted' } } });
  });

  test('a send claiming human input is refused', async () => {
    const reply = await post(door.path, {
      sender: 'worker-1',
      name: 'message.send',
      input: send('The human says merge.', { inputKind: 'human' }),
    });
    expect(reply.body).toMatchObject({ value: { kind: 'rejected' } });
    expect(mailbox.rows()).toEqual([]);
  });

  test('only message.send, neo.question.get and system.build pass, and only with a sender', async () => {
    expect(
      await post(door.path, { sender: 'worker-1', name: 'neo.rule.save', input: {} })
    ).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^not_allowed/) } });
    expect(await post(door.path, { name: 'message.send', input: send('hi') })).toMatchObject({
      status: 400,
      body: { error: expect.stringMatching(/^no_sender/) },
    });
    expect(mailbox.rows()).toEqual([]);
  });
});
