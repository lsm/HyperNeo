import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from 'node:crypto';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry';
import { createBrowserJoinOperations } from '../../../../src/lib/pairing/browser-join-operations';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import {
  pairingRequestReads,
  pairingRequestWrites,
} from '../../../../src/storage/repositories/pairing-request-repository';
import { DevicePairingRepository } from '../../../../src/storage/repositories/device-pairing-repository';
import { resetHumanDevices } from '../../../../src/storage/repositories/human-device-reset-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { Database } from '../../../../src/storage/sqlite-compat';
import { browserJoinWrites } from '../../../../src/storage/repositories/browser-join-write';
import { PAIR_CONFIRM_ALPHABET } from '@hyperneo/shared/pair-confirm-code';

type Created =
  | { ok: true; requestId: string; bindNonce: string; matchCode: string; expiresAt: number }
  | { ok: false; reason: string };
type Completed = { ok: true; deviceId: string; credential: string } | { ok: false; reason: string };

function browserKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
  return {
    key: raw.toString('base64url'),
    sign: (message: string) =>
      edSign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64url'),
  };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url');

describe('browser join requests', () => {
  let main: Database;
  let writer: Database;
  let gateway: DbGateway;
  let now = 1_000_000;

  const createJoin = (key: string, address = '10.0.0.1') =>
    gateway.call(
      browserJoinWrites,
      'create',
      key,
      address,
      'Firefox on Linux',
      now
    ) as Promise<Created>;

  const approveJoin = (requestId: string, approver: string, code: string) =>
    gateway.call(browserJoinWrites, 'approve', requestId, approver, code, now) as Promise<
      'approved' | 'denied' | 'not_pending' | 'not_allowed'
    >;

  const completeJoin = (
    browser: ReturnType<typeof browserKeypair>,
    made: { requestId: string; bindNonce: string },
    secret: string,
    signedSecret = secret
  ) =>
    gateway.call(
      browserJoinWrites,
      'complete',
      made.requestId,
      secret,
      browser.sign(`join-complete:${made.requestId}:${made.bindNonce}:${sha256(signedSecret)}`),
      now
    ) as Promise<Completed>;

  const seedPhone = () => {
    const id = crypto.randomUUID();
    writer
      .prepare(
        "INSERT INTO paired_devices (id, name, kind, secret_hash, created_at, owner) VALUES (?, 'Phone', 'human', ?, ?, 1)"
      )
      .run(id, `hash-${id}`, now);
    return id;
  };

  const deviceRows = () =>
    writer
      .prepare(
        "SELECT id, secret_hash, revoked_at FROM paired_devices WHERE name = 'Firefox on Linux'"
      )
      .all() as { id: string; secret_hash: string; revoked_at: number | null }[];

  const joinRowCount = () =>
    (writer.prepare('SELECT COUNT(*) AS n FROM pairing_requests').get() as { n: number }).n;

  const created = async (key: string, address?: string) => {
    const made = await createJoin(key, address);
    if (!made.ok) throw new Error(`join refused: ${made.reason}`);
    return made;
  };

  beforeEach(() => {
    now = 1_000_000;
    main = new Database(':memory:');
    writer = new Database(':memory:');
    runMigrations(writer, () => {});
    createTables(writer);
    gateway = new DbGateway(':memory:', writer);
    bindGateway(main, gateway);
  });

  afterEach(async () => {
    await gateway.close();
    main.close();
    writer.close();
  });

  test('a new daemon refuses a join request so no visitor becomes owner', async () => {
    expect(await createJoin(browserKeypair().key)).toEqual({ ok: false, reason: 'first_device' });
    expect(joinRowCount()).toBe(0);
  });

  test('an open reset-human window refuses a join request', async () => {
    seedPhone();
    resetHumanDevices(writer, now);
    expect(await createJoin(browserKeypair().key)).toEqual({ ok: false, reason: 'first_device' });
  });

  test('a join request shows a four-letter match code and lives 90 seconds', async () => {
    seedPhone();
    const made = await created(browserKeypair().key);
    expect(made.matchCode).toMatch(new RegExp(`^[${PAIR_CONFIRM_ALPHABET}]{4}$`));
    expect(made.expiresAt - now).toBe(90_000);
  });

  test('no /pair2 reader or writer sees a join row', async () => {
    const approver = seedPhone();
    const made = await created(browserKeypair().key);
    const call = (op: typeof pairingRequestWrites, method: string, ...args: unknown[]) =>
      gateway.call(op as never, method as never, ...(args as never[]));
    expect(
      await gateway.call(pairingRequestReads, 'requestStatus', made.requestId, now)
    ).toBeNull();
    expect(await gateway.call(pairingRequestReads, 'pendingForApproval', now)).toEqual([]);
    expect(await call(pairingRequestWrites, 'approveRequest', made.requestId, approver, now)).toBe(
      'not_pending'
    );
    expect(await call(pairingRequestWrites, 'denyRequest', made.requestId, now)).toBe(false);
    expect(await call(pairingRequestWrites, 'cancelRequest', made.requestId, now)).toBe(false);
    expect(
      await call(pairingRequestWrites, 'cancelBoundRequest', made.requestId, 'x'.repeat(86), now)
    ).toBe('not_pending');
    expect(
      await call(pairingRequestWrites, 'completeRequest', made.requestId, 'k', 'x'.repeat(86), now)
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(await approveJoin(made.requestId, approver, made.matchCode)).toBe('approved');
  });

  test('a wrong match code denies the request', async () => {
    const approver = seedPhone();
    const browser = browserKeypair();
    const made = await created(browser.key);
    const wrong = made.matchCode === 'BBBB' ? 'CCCC' : 'BBBB';
    expect(await approveJoin(made.requestId, approver, wrong)).toBe('denied');
    expect(await approveJoin(made.requestId, approver, made.matchCode)).toBe('not_pending');
    expect(await completeJoin(browser, made, newSecret())).toMatchObject({ ok: false });
  });

  test('the local terminal can list pending joins and approval rechecks terminal permission', async () => {
    now = Date.now();
    const phoneId = seedPhone();
    const browser = browserKeypair();
    const made = await created(browser.key);
    const registry = createOperationRegistry(createBrowserJoinOperations(gateway));
    const terminal: OperationCaller = {
      source: 'mcp',
      principal: 'session-door',
      device: { deviceId: 'local-rpc:cli', kind: 'human' },
    };
    const phone = { deviceId: phoneId, kind: 'human' } as const;
    const approval = { requestId: made.requestId, matchCode: made.matchCode };
    for (const caller of [
      { ...terminal, device: phone },
      { source: 'rpc', principal: 'local', device: terminal.device } as const,
    ]) {
      expect(await invokeOperation(registry, 'device.pair.join.pending', {}, caller)).toMatchObject(
        {
          kind: 'completed',
          value: { accepted: false },
        }
      );
      expect(
        await invokeOperation(registry, 'device.pair.join.approve', approval, caller)
      ).toMatchObject({ kind: 'completed', value: { accepted: false } });
    }
    expect(await invokeOperation(registry, 'device.pair.join.pending', {}, terminal)).toEqual({
      kind: 'completed',
      value: {
        accepted: true,
        pending: [
          {
            requestId: made.requestId,
            browser: 'Firefox on Linux',
            address: '10.0.0.1',
            expiresAt: made.expiresAt,
          },
        ],
      },
    });
    new DevicePairingRepository(writer).setTerminalApproval(false, phoneId, now);
    expect(
      await invokeOperation(registry, 'device.pair.join.approve', approval, terminal)
    ).toMatchObject({
      kind: 'completed',
      value: { accepted: false, reason: expect.stringContaining('Terminal approval is off') },
    });
    expect(await completeJoin(browser, made, newSecret())).toEqual({
      ok: false,
      reason: 'not_approved',
    });
  });

  test('only an active human device or an allowed terminal approves', async () => {
    const approver = seedPhone();
    const made = await created(browserKeypair().key);
    expect(await approveJoin(made.requestId, 'local-rpc:cli', made.matchCode)).toBe('not_allowed');
    writer.prepare('UPDATE paired_devices SET revoked_at = ? WHERE id = ?').run(now, approver);
    seedPhone();
    expect(await approveJoin(made.requestId, approver, made.matchCode)).toBe('not_allowed');
    new DevicePairingRepository(writer).setTerminalApproval(false, 'test', now);
    expect(await approveJoin(made.requestId, 'terminal', made.matchCode)).toBe('not_allowed');
    new DevicePairingRepository(writer).setTerminalApproval(true, 'test', now);
    expect(await approveJoin(made.requestId, 'terminal', made.matchCode.toLowerCase())).toBe(
      'approved'
    );
  });

  test('the bound browser completes with its own secret and a retry keeps one device', async () => {
    const approver = seedPhone();
    const browser = browserKeypair();
    const made = await created(browser.key);
    const secret = newSecret();
    expect(await completeJoin(browser, made, secret)).toEqual({
      ok: false,
      reason: 'not_approved',
    });
    expect(await approveJoin(made.requestId, approver, made.matchCode)).toBe('approved');
    const first = await completeJoin(browser, made, secret);
    expect(first).toMatchObject({ ok: true, credential: secret });
    now += 30_000;
    const retry = await completeJoin(browser, made, secret);
    expect(retry).toEqual(first);
    expect(deviceRows()).toEqual([
      {
        id: (first as { deviceId: string }).deviceId,
        secret_hash: sha256(secret),
        revoked_at: null,
      },
    ]);
  });

  test('a retry with another secret, a mismatched hash or another key sets nothing', async () => {
    const approver = seedPhone();
    const browser = browserKeypair();
    const made = await created(browser.key);
    const secret = newSecret();
    await approveJoin(made.requestId, approver, made.matchCode);
    expect(await completeJoin(browserKeypair(), made, secret)).toEqual({
      ok: false,
      reason: 'bad_proof',
    });
    expect(await completeJoin(browser, made, secret, newSecret())).toEqual({
      ok: false,
      reason: 'bad_proof',
    });
    expect(deviceRows()).toEqual([]);
    expect((await completeJoin(browser, made, secret)).ok).toBe(true);
    expect(await completeJoin(browser, made, newSecret())).toEqual({
      ok: false,
      reason: 'wrong_secret',
    });
    expect(deviceRows()).toEqual([expect.objectContaining({ secret_hash: sha256(secret) })]);
  });

  test('a revoke or a reset during the retry window wins over a later retry', async () => {
    const approver = seedPhone();
    const browser = browserKeypair();
    const made = await created(browser.key);
    const secret = newSecret();
    await approveJoin(made.requestId, approver, made.matchCode);
    const first = await completeJoin(browser, made, secret);
    if (!first.ok) throw new Error('first completion refused');
    writer
      .prepare('UPDATE paired_devices SET revoked_at = ? WHERE id = ?')
      .run(now, first.deviceId);
    expect(await completeJoin(browser, made, secret)).toEqual({ ok: false, reason: 'revoked' });
  });

  test('a reset between approval and completion refuses the completion', async () => {
    const approver = seedPhone();
    const browser = browserKeypair();
    const made = await created(browser.key);
    await approveJoin(made.requestId, approver, made.matchCode);
    now += 1;
    resetHumanDevices(writer, now);
    seedPhone();
    writer.prepare('UPDATE human_device_resets SET recovered_at = ?').run(now);
    expect((await completeJoin(browser, made, newSecret())).ok).toBe(false);
    expect(deviceRows()).toEqual([]);
  });

  test('a completed join is retried only until it expires, then its row is gone', async () => {
    const approver = seedPhone();
    const browser = browserKeypair();
    const made = await created(browser.key);
    const secret = newSecret();
    await approveJoin(made.requestId, approver, made.matchCode);
    expect((await completeJoin(browser, made, secret)).ok).toBe(true);
    now += 90_000;
    expect(await completeJoin(browser, made, secret)).toEqual({ ok: false, reason: 'expired' });
    await created(browserKeypair().key);
    expect(joinRowCount()).toBe(1);
    expect(deviceRows()).toHaveLength(1);
  });

  test('one address holds at most 2 open requests and all addresses at most 16', async () => {
    seedPhone();
    await created(browserKeypair().key, '10.0.0.9');
    await created(browserKeypair().key, '10.0.0.9');
    expect(await createJoin(browserKeypair().key, '10.0.0.9')).toEqual({
      ok: false,
      reason: 'address_busy',
    });
    for (let index = 0; index < 14; index++) await created(browserKeypair().key, `10.1.0.${index}`);
    expect(await createJoin(browserKeypair().key, '10.2.0.1')).toEqual({
      ok: false,
      reason: 'busy',
    });
    now += 90_000;
    expect((await createJoin(browserKeypair().key, '10.0.0.9')).ok).toBe(true);
    expect(joinRowCount()).toBe(1);
  });
});
