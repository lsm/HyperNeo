import { sessionUnavailable } from '../session-resolution/session-lookup.ts';
import type { Database } from '../../storage/database.ts';
import {
  SessionScheduleRepository,
  type SessionSchedule,
} from '../../storage/repositories/session-schedule-repository.ts';
import type { z } from 'zod';
import type {
  WorkInputEvidenceSchema,
  WorkInputReceiptSchema,
  WorkStatus,
  WorkTurnQuestion,
} from '../drivers/types.ts';
import { createMailboxEntry } from '../mailbox/entry.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { enqueueMailboxAdmission } from '../../storage/repositories/mailbox-admission-write.ts';
import { invokeOperation } from '../operations/invoke.ts';
import type { OperationRegistry } from '../operations/registry.ts';
import { hyperneoWorkStatus } from '../drivers/hyperneo-adapter.ts';
import { neoSessionStatus } from '../neo/session-status.ts';
import { SCHEDULED_WAKE_ATTENTION, type NeoAttentionEvent } from '../neo/attention/decide.ts';
import type { WaitProbeOccurrence } from '../neo/wait-probe.ts';
import type { ScheduleWakeUpdate } from './session-schedules.ts';
import type { ScheduleTargetStatus } from './session-schedule-fire.ts';

type WorkInputReceipt = z.infer<typeof WorkInputReceiptSchema>;
type WorkInputEvidence = z.infer<typeof WorkInputEvidenceSchema>;

const accepted = (evidence: WorkInputEvidence | undefined, receipt: WorkInputReceipt) =>
  evidence?.receipt.executionId === receipt.executionId &&
  evidence.receipt.inputId === receipt.inputId &&
  (evidence.state === 'observed' || evidence.transcriptState === 'accepted');

export type AttendScheduledWake = (
  sessionId: string,
  event: NeoAttentionEvent
) => Promise<boolean | 'target_gone'>;

export function createScheduleDelivery(
  db: Database,
  registry: () => OperationRegistry,
  attendScheduledWake?: AttendScheduledWake
) {
  const caller = { source: 'internal' as const, role: 'neo' as const };
  const call = async (name: string, input: unknown, waitProbe?: WaitProbeOccurrence) => {
    const outcome = await invokeOperation(
      registry(),
      name,
      input,
      waitProbe ? { ...caller, waitProbe } : caller
    );
    if (outcome.kind !== 'completed') throw new Error(outcome.message);
    const value = outcome.value as
      | {
          ok: true;
          value: {
            status?: WorkStatus;
            archived?: boolean;
            inputId?: string;
            unconfirmed?: boolean;
            receipt?: WorkInputReceipt;
            inputEvidence?: WorkInputEvidence;
            turnQuestion?: WorkTurnQuestion;
          };
        }
      | { ok: false; reason: string; detail: string; notSent?: true };
    return value;
  };
  const refused = (name: string, value: { reason: string; detail: string }) =>
    value.reason !== 'not_found' && value.reason !== 'not_open'
      ? new Error(value.detail ?? `${name} refused`)
      : null;
  const readStatus = async (input: unknown) => {
    const value = await call('work.status', input);
    const error = value.ok || value.reason === 'busy' ? null : refused('work.status', value);
    if (error) throw error;
    return value;
  };
  return {
    status: async (ref: SessionSchedule['target']): Promise<ScheduleTargetStatus> => {
      if (ref.adapter === 'hyperneo' && !ref.daemon && ref.id.startsWith('neo:')) {
        const session = db.getSession(ref.id);
        if (!session) return 'not_found';
        if (sessionUnavailable(session.status)) return 'not_open';
        return hyperneoWorkStatus(session.status, neoSessionStatus(session.processingState));
      }
      const result = await readStatus({ ref });
      if (!result.ok && result.reason === 'busy') return 'running';
      if (!result.ok) return result.reason === 'not_found' ? 'not_found' : 'not_open';
      if (!result.value?.status) throw new Error('work.status returned no work');
      if (result.value.status === 'stopped' && ref.adapter === 'hyperneo' && !ref.daemon) {
        const session = db.getSession(ref.id);
        if (!session) return 'not_found';
        if (sessionUnavailable(session.status)) return 'not_open';
      }
      const { status, turnQuestion } = result.value;
      if (status === 'stopped' && result.value.archived) return 'archived';
      return status === 'needs_you' && turnQuestion && !turnQuestion.answerInApp ? 'done' : status;
    },
    deliver: async (
      schedule: SessionSchedule,
      messageId: string,
      text: string,
      expiresAt?: number,
      wakeUpdate?: ScheduleWakeUpdate
    ): Promise<void | 'target_gone' | 'unconfirmed'> => {
      const source = {
        scheduleId: schedule.id,
        sourceKind: schedule.sourceKind,
        sourceId: schedule.sourceId,
      };
      const origin = `scheduled_wake:${JSON.stringify(source)}`;
      const message = `<daemon-note kind="scheduled_wake">\n${text.replace(/</g, '&lt;')}\n</daemon-note>`;
      const ref = schedule.target;
      if (ref.adapter !== 'hyperneo' || ref.daemon) {
        const repo = new SessionScheduleRepository(db.getDatabase(), db);
        if (!repo.reserveExternalDelivery(schedule, messageId)) {
          const receipt = repo.deliveryReceipt(schedule.id, messageId) as WorkInputReceipt | null;
          if (!receipt) return 'unconfirmed';
          const read = await readStatus({ ref, receipt });
          return read.ok && accepted(read.value.inputEvidence, receipt) ? undefined : 'unconfirmed';
        }
        const sent = await call(
          'work.send',
          { ref, message, from: origin, notice: true },
          expiresAt === undefined ? undefined : { sourceId: schedule.sourceId, reviewAt: expiresAt }
        );
        if (!sent.ok) {
          const error = refused('work.send', sent);
          if (!error) return 'target_gone';
          if (sent.notSent) repo.releaseExternalDelivery(schedule, messageId);
          throw error;
        }
        if (!sent.value.unconfirmed) return undefined;
        if (sent.value.receipt)
          repo.saveDeliveryReceipt(schedule.id, messageId, sent.value.receipt);
        return 'unconfirmed';
      }
      const metadata = { ...source, title: wakeUpdate?.title ?? schedule.note };
      const update = wakeUpdate && {
        pendingJobId: schedule.pendingJobId,
        previousNote: wakeUpdate.previousNote,
        note: wakeUpdate.note,
      };
      const now = Date.now();
      const attended = await attendScheduledWake?.(ref.id, {
        kind: SCHEDULED_WAKE_ATTENTION,
        subject: { type: 'schedule', id: schedule.id },
        since: now,
        legacyDelivery: { sessionId: ref.id, messageUuid: messageId },
        scheduledWake: { metadata, pendingJobId: schedule.pendingJobId, firedAt: now, update },
        facts: { text: message },
      });
      if (attended) return attended === 'target_gone' ? attended : undefined;
      const sent = await gatewayFor(db.getDatabase()).call(
        enqueueMailboxAdmission,
        'enqueueScheduled',
        createMailboxEntry({
          to: { kind: 'session', sessionId: ref.id },
          origin,
          messageUuid: messageId,
          message: {
            type: 'user',
            message: { role: 'user', content: message },
            parent_tool_use_id: null,
            inputKind: 'system',
            neoWakeEvent: true,
          },
        }),
        metadata,
        update
      );
      if (sent === 'target_gone') return sent;
    },
  };
}
