import { holdNeoWorkerReport } from '../../lib/neo/attention/hold-report.ts';
import {
  closedNeoRequest,
  neoRequestAskId,
  neoRequestTodoId,
  recordNeoRequestTodo,
} from '../../lib/neo/request-todo.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import { NeoMatterRepository } from './neo-matter-repository.ts';

type Hold = Parameters<typeof holdNeoWorkerReport>[2];
type Held = ReturnType<typeof holdNeoWorkerReport>;

export type NeoWorkerReport = Pick<
  Hold,
  'sessionId' | 'origin' | 'sender' | 'incident' | 'media' | 'files'
> & {
  kind: string;
  text: string;
  note: string;
  todoId: string | null;
  request: boolean;
  retry?: { key: string; fingerprint: string };
  now: number;
};

export const recordNeoWorkerReport = defineDbOp({
  name: 'neo.workerReport.record',
  mode: 'write',
  run: (
    db: Database,
    report: NeoWorkerReport,
    changes
  ): { closed: string } | (Held & { opened: boolean }) => {
    const { incident, request, retry, now } = report;
    let opened = false;
    const onChanged = () => {
      opened = true;
    };
    const store = new NeoMatterRepository(db, onChanged, undefined, undefined, changes);
    const closed = request ? closedNeoRequest(store, incident) : null;
    if (closed) return { closed };
    const jobs = new JobQueueRepository(db);
    const todoId = request ? neoRequestTodoId(incident) : report.todoId;
    let urgent = false;
    const submit = () => {
      const held = holdNeoWorkerReport(
        jobs,
        {
          kind: 'worker.report',
          subject: todoId ? { type: 'todo', id: todoId } : { type: 'worker', id: report.sender },
          since: now,
          facts: { kind: report.kind, text: report.note },
        },
        {
          sessionId: report.sessionId,
          origin: report.origin,
          sender: report.sender,
          ask: request ? neoRequestAskId(incident) : undefined,
          incident,
          keepConsumed: false,
          media: report.media,
          files: report.files,
        }
      );
      urgent = held.urgent;
      return held.receipt;
    };
    const receipt = retry
      ? jobs.commitSubmissionReceipt(retry.key, retry.fingerprint, submit)
      : submit();
    if (request && receipt.kind === 'accepted')
      recordNeoRequestTodo(store, {
        incident,
        neoSession: report.sessionId,
        sender: report.sender,
        text: report.text,
        messageId: receipt.messageId,
        now,
      });
    return { receipt, urgent, opened };
  },
});
