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
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';
import type { WorkRef } from '../../lib/drivers/types.ts';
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
  harder?: WorkRef;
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
  ):
    | { closed: string }
    | (Omit<Held, 'receipt'> & {
        receipt: Held['receipt'] | { kind: 'rejected'; reason: string };
        opened: boolean;
      }) => {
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
      if (report.harder && todoId) {
        const context = new NeoTodoSessionRepository(db).reportContext(todoId, report.harder);
        const todo = context?.todo;
        const routing = todo?.named?.routing as { automatic?: boolean } | undefined;
        if (
          !todo ||
          todo.state !== 'doing' ||
          context?.ask.sessionId !== report.sessionId ||
          !routing?.automatic
        )
          return {
            kind: 'rejected' as const,
            reason: 'harder requires your active, automatically routed todo.',
          };
        store.updateTodo(
          todo,
          { named: { ...todo.named, routing: { ...routing, harder: { report: report.note } } } },
          now
        );
      }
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
