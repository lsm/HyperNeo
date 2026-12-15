import { expect, spyOn, test } from 'bun:test';
import { ProcessingStateManager } from '../../../../src/lib/agent/processing-state-manager.ts';
import { planSessionDoorCall } from '../../../../src/lib/messaging/session-door.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import {
  createRestartReservationOperation,
  planRestartReservation,
  RestartReservation,
  restartReservation,
} from '../../../../src/lib/system/restart-reservation.ts';
import {
  createTestDb,
  createTestInternalEventBus,
  createTestSession,
} from '../../../helpers/database.ts';

const clear = { neo: 'idle', streams: false, speech: false, workerTurn: false } as const;
const caller = {
  source: 'mcp',
  principal: 'session-door',
  sessionId: 'cli',
  device: { deviceId: 'fixture', kind: 'human' },
} as const;

test.each([
  { facts: clear, expected: { value: true } },
  { facts: { ...clear, neo: 'busy' }, expected: { reason: 'neo_busy' } },
  { facts: { ...clear, neo: 'unavailable' }, expected: { reason: 'unavailable' } },
  { facts: { ...clear, streams: true }, expected: { reason: 'voice_busy' } },
  { facts: { ...clear, speech: true }, expected: { reason: 'voice_busy' } },
  { facts: { ...clear, workerTurn: true }, expected: { reason: 'worker_busy' } },
])('planRestartReservation admits only clear facts (%j)', ({ facts, expected }) => {
  expect(planRestartReservation(facts)).toEqual(expected);
});

test('reservation expires without extending on a repeated request', () => {
  const reservation = new RestartReservation();
  expect(reservation.reserve(() => clear, 100)).toEqual({
    ok: true,
    pid: process.pid,
    expiresAt: 15_100,
  });
  expect(reservation.reserve(() => clear, 200)).toEqual({ ok: false, reason: 'updating' });
  expect(reservation.remaining(15_100)).toBe(0);
  expect(reservation.reserve(() => clear, 15_100)).toHaveProperty('ok', true);
});

test('a running worker turn holds a restart for five minutes from the first refusal', async () => {
  const reservation = new RestartReservation();
  const limit = 5 * 60_000;
  const busy = { ok: false, reason: 'worker_busy' } as const;
  const first = Promise.withResolvers<number>();
  reservation.trackWorkerTurn(first.promise);
  expect(reservation.reserve(() => clear, 100)).toEqual(busy);
  reservation.trackWorkerTurn(new Promise(() => {}));
  first.resolve(0);
  await first.promise;
  expect(reservation.reserve(() => clear, 99 + limit)).toEqual(busy);
  expect(reservation.reserve(() => ({ ...clear, neo: 'busy' }), 100 + limit)).toEqual({
    ok: false,
    reason: 'neo_busy',
  });
  expect(reservation.reserve(() => clear, 101 + limit)).toHaveProperty('ok', true);
  expect(reservation.reserve(() => clear, 20_000 + limit)).toEqual(busy);
});

test('an abandoned update leaves the next one a full worker hold', async () => {
  const reservation = new RestartReservation();
  const minute = 60_000;
  const busy = { ok: false, reason: 'worker_busy' } as const;
  reservation.trackWorkerTurn(new Promise(() => {}));
  expect(reservation.reserve(() => clear, 0)).toEqual(busy);
  expect(reservation.reserve(() => clear, 31 * minute)).toEqual(busy);
  expect(reservation.reserve(() => clear, 36 * minute - 1)).toEqual(busy);
  expect(reservation.reserve(() => clear, 36 * minute)).toHaveProperty('ok', true);
});

test('an update that keeps asking is not held again by later worker turns', async () => {
  const reservation = new RestartReservation();
  const minute = 60_000;
  const first = Promise.withResolvers<number>();
  reservation.trackWorkerTurn(first.promise);
  expect(reservation.reserve(() => clear, 0)).toHaveProperty('reason', 'worker_busy');
  first.resolve(0);
  await first.promise;
  const neoBusy = () => ({ ...clear, neo: 'busy' });
  expect(reservation.reserve(neoBusy, 20 * minute)).toHaveProperty('reason', 'neo_busy');
  reservation.trackWorkerTurn(new Promise(() => {}));
  expect(reservation.reserve(() => clear, 40 * minute)).toHaveProperty('ok', true);
});

test('a restart is granted as soon as the worker turn ends', async () => {
  const reservation = new RestartReservation();
  const turn = Promise.withResolvers<number>();
  reservation.trackWorkerTurn(turn.promise);
  expect(reservation.reserve(() => clear, 100)).toEqual({ ok: false, reason: 'worker_busy' });
  turn.resolve(0);
  await turn.promise;
  expect(reservation.reserve(() => clear, 200)).toHaveProperty('ok', true);
});

test('missing status fails closed and leaves no reservation', () => {
  const reservation = new RestartReservation();
  expect(
    reservation.reserve(() => {
      throw new Error('offline');
    })
  ).toEqual({ ok: false, reason: 'unavailable' });
  expect(reservation.remaining()).toBe(0);
});

test('reservation is available only through the paired local session door', async () => {
  let reads = 0;
  const reservation = new RestartReservation();
  const registry = createOperationRegistry([
    createRestartReservationOperation(() => {
      reads++;
      return clear;
    }, reservation),
  ]);
  for (const denied of [
    { ...caller, source: 'rpc' as const, principal: 'local' },
    { ...caller, principal: undefined },
    { ...caller, device: { deviceId: 'agent', kind: 'agent' as const } },
  ]) {
    const result = await invokeOperation(registry, 'system.restart.reserve', {}, denied);
    expect(
      result.kind === 'failed' ||
        (result.kind === 'completed' && (result.value as { ok: boolean }).ok === false)
    ).toBe(true);
  }
  expect(reads).toBe(0);
  expect(
    planSessionDoorCall({ sender: 'cli', name: 'system.restart.reserve', input: {} }, caller.device)
  ).toHaveProperty('value');
  expect(await invokeOperation(registry, 'system.restart.reserve', {}, caller)).toHaveProperty(
    'value.ok',
    true
  );
  expect(reads).toBe(1);
});

test('a Neo turn waits for expiration and retains its pending input', async () => {
  const db = await createTestDb();
  const events = await createTestInternalEventBus();
  const id = 'neo:10000000-0000-4000-8000-000000000001';
  await db.createSession(createTestSession(id));
  db.getDatabase()
    .prepare(
      "INSERT INTO neo_session_bindings(session_id, concern_id, kind) VALUES (?, NULL, 'neo')"
    )
    .run(id);
  const manager = new ProcessingStateManager(id, events, db);
  const held = spyOn(restartReservation, 'remaining').mockReturnValue(10);
  try {
    await manager.setQueued('pending-input');
    const pending = manager.setProcessing('pending-input');
    expect(manager.getState()).toMatchObject({ status: 'queued', messageId: 'pending-input' });
    held.mockReturnValue(0);
    await pending;
    expect(manager.getState()).toMatchObject({ status: 'processing', messageId: 'pending-input' });
  } finally {
    held.mockRestore();
    db.close();
  }
});

test('interrupting a deferred Neo turn preserves the interrupted state', async () => {
  const db = await createTestDb();
  const events = await createTestInternalEventBus();
  const id = 'neo:10000000-0000-4000-8000-000000000001';
  await db.createSession(createTestSession(id));
  db.getDatabase()
    .prepare(
      "INSERT INTO neo_session_bindings(session_id, concern_id, kind) VALUES (?, NULL, 'neo')"
    )
    .run(id);
  const manager = new ProcessingStateManager(id, events, db);
  const held = spyOn(restartReservation, 'remaining').mockReturnValue(10);
  try {
    await manager.setQueued('pending-input');
    const pending = manager.setProcessing('pending-input');
    await manager.setInterrupted();
    held.mockReturnValue(0);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(manager.getState().status).toBe('interrupted');
  } finally {
    held.mockRestore();
    db.close();
  }
});

test('Neo delivery blocks a restart until admission finishes even on failure', async () => {
  const reservation = new RestartReservation();
  await expect(
    reservation.admitNeoInput(async () => {
      expect(reservation.reserve(() => clear)).toEqual({ ok: false, reason: 'neo_busy' });
      throw new Error('cancelled');
    })
  ).rejects.toThrow('cancelled');
  expect(reservation.reserve(() => clear)).toHaveProperty('ok', true);
});
