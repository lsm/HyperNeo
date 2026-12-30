import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { SESSION_DOOR_PRINCIPAL } from '../pairing/pairing-operations.ts';
import { sleep } from '../utils/sleep.ts';
import { fileHealth } from './file-health.ts';

type IdleFacts = { neo: string; streams: boolean; speech: boolean };
type RestartFacts = IdleFacts & { workerTurn: boolean };
const WORKER_HOLD_MS = 5 * 60_000;
const UPDATE_ABANDONED_MS = 30 * 60_000;
type Reservation = { ok: true; pid: number; expiresAt: number } | { ok: false; reason: string };

export function planRestartReservation(facts: RestartFacts): { value: true } | { reason: string } {
  if (facts.neo === 'unavailable') return { reason: 'unavailable' };
  if (facts.neo !== 'idle') return { reason: 'neo_busy' };
  if (facts.streams || facts.speech) return { reason: 'voice_busy' };
  if (facts.workerTurn) return { reason: 'worker_busy' };
  return { value: true };
}

export class RestartReservation {
  private expiresAt = 0;
  private workerTurns = 0;
  private neoAdmissions = 0;
  private heldSince: number | null = null;
  private askedAt = 0;

  remaining(now = Date.now()): number {
    return Math.max(0, this.expiresAt - now);
  }

  async admitNeoInput<T>(admit: () => Promise<T>): Promise<T> {
    while (this.remaining()) await sleep(this.remaining());
    this.neoAdmissions++;
    try {
      return await admit();
    } finally {
      this.neoAdmissions--;
    }
  }

  trackWorkerTurn(finished: Promise<unknown>): void {
    this.workerTurns++;
    const clear = () => {
      this.workerTurns--;
    };
    void finished.then(clear, clear);
  }

  reserve(read: () => IdleFacts, now = Date.now(), stalled = false): Reservation {
    if (this.remaining(now)) return { ok: false, reason: 'updating' };
    if (!stalled && this.neoAdmissions) return { ok: false, reason: 'neo_busy' };
    if (now - this.askedAt > UPDATE_ABANDONED_MS) this.heldSince = null;
    this.askedAt = now;
    try {
      const heldSince = this.heldSince ?? now;
      const workerTurn = this.workerTurns > 0 && now - heldSince < WORKER_HOLD_MS;
      const plan = stalled ? { value: true } : planRestartReservation({ ...read(), workerTurn });
      if ('reason' in plan) {
        if (plan.reason === 'worker_busy') this.heldSince = heldSince;
        return { ok: false, reason: plan.reason };
      }
      this.heldSince = null;
      this.expiresAt = now + 15_000;
      return { ok: true, pid: process.pid, expiresAt: this.expiresAt };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }
}

export const restartReservation = new RestartReservation();

export function createRestartReservationOperation(
  read: () => IdleFacts,
  reservation = restartReservation
) {
  const reserve = (superpipe({})('system.restart.reserve') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) =>
        caller.source === 'mcp' &&
        caller.principal === SESSION_DOOR_PRINCIPAL &&
        caller.device?.kind === 'human'
          ? { value: caller }
          : { reason: { ok: false as const, reason: 'local_session_socket_required' } },
      'caller',
      'result:reservation'
    )
    .pipe(fileHealth, 'reservation', 'files')
    .pipe(
      (files: Awaited<ReturnType<typeof fileHealth>>) =>
        reservation.reserve(read, Date.now(), files === 'stalled'),
      'files',
      'reservation'
    )
    .endAsync('reservation') as (_input: unknown, caller: OperationCaller) => Promise<Reservation>;
  return defineOperation({
    name: 'system.restart.reserve',
    description:
      'Reserve an idle daemon restart for 15 seconds through the paired local session socket. Unless file access stalls, busy or unavailable state defers the restart; running worker turns defer it for at most five minutes after the first worker_busy refusal, counted afresh when nobody has asked for 30 minutes.',
    inputSchema: z.strictObject({}),
    resultSchema: z.union([
      z.object({
        ok: z.literal(true),
        pid: z.number().int().positive(),
        expiresAt: z.number().int(),
      }),
      z.object({ ok: z.literal(false), reason: z.string() }),
    ]),
    policy: { safetyClass: 'human_only' },
    execute: async (input, caller) => reserve(input, caller),
  });
}
