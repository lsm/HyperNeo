import type { CodingMergeLocalAdmission, CodingMergeLocalRequest } from './merge-local-state.ts';
import { codingSmokeWrites } from './smoke-admission-db.ts';
import type { CodingSmokeRequest } from './smoke-operation.ts';
import { codingMergeReceiptWrites } from './merge-receipt-db.ts';
import { WorkRefSchema, type WorkRef } from '../../../drivers/types.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { githubUrlKey, parsePrUrl } from '../../../github/parse-pr-url.ts';
import { CodingActor } from './stage-facts.ts';
import type { NeoDeployRead } from './deploy-checks.ts';
const Text = z.string().trim().min(1);
const Evidence = z.array(Text).min(1);
export const CodingMergeGate = z.object({
  url: Text.refine((url) => !!parsePrUrl(url)),
  head: Text,
  acceptanceContract: Text,
  write: WorkRefSchema,
  reviewer: z.union([Text, WorkRefSchema]),
  qa: WorkRefSchema,
  evidence: Evidence,
});
export type CodingMergeGate = z.infer<typeof CodingMergeGate>;
export const CodingSmoke = z.object({
  actor: CodingActor,
  ref: WorkRefSchema,
  mergeCommit: Text,
  verdict: z.enum(['pass', 'fail', 'inapplicable']),
  evidence: Evidence,
  reason: Text.optional(),
  build: z.object({ daemon: Text, commit: Text }).optional(),
});
export type CodingSmoke = z.infer<typeof CodingSmoke>;
export const sameCodingWorkRef = (a: WorkRef, b: WorkRef) =>
  a.adapter === b.adapter && a.id === b.id && a.daemon === b.daemon;
export type CodingDelivery = { gate: CodingMergeGate; smoke: CodingSmoke | null };
export class CodingDeliveryFactsRepository {
  constructor(private readonly db: Database) {}
  read(todoId: string, url: string, head: string): CodingDelivery | null {
    const row = this.db
      .prepare(`SELECT gate_json AS gate, smoke_json AS smoke FROM pack_coding_delivery_facts
        WHERE todo_id = ? AND url = ? AND head = ?`)
      .get(todoId, githubUrlKey(url), head) as { gate: string; smoke: string | null } | undefined;
    return row
      ? {
          gate: CodingMergeGate.parse(JSON.parse(row.gate)),
          smoke: row.smoke ? CodingSmoke.parse(JSON.parse(row.smoke)) : null,
        }
      : null;
  }
  mergeLocalCurrent(input: CodingMergeLocalRequest) {
    return gatewayFor(this.db).call(codingMergeReceiptWrites, 'snapshot', input);
  }
  recordGateCurrent(
    todoId: string,
    gate: CodingMergeGate,
    admission?: CodingMergeLocalAdmission
  ): Promise<boolean> {
    return gatewayFor(this.db).call(codingMergeReceiptWrites, 'record', todoId, gate, admission);
  }
  recordGate(todoId: string, input: CodingMergeGate): void {
    const gate = CodingMergeGate.parse(input);
    this.db
      .prepare(`INSERT INTO pack_coding_delivery_facts (todo_id, url, head, gate_json)
      VALUES (?, ?, ?, ?) ON CONFLICT(todo_id, url, head) DO UPDATE SET gate_json = excluded.gate_json
      WHERE json_remove(gate_json, '$.evidence') = json_remove(excluded.gate_json, '$.evidence')`)
      .run(todoId, githubUrlKey(gate.url), gate.head, JSON.stringify(gate));
  }
  recordAssignedSmokeCurrent(input: CodingSmokeRequest, deploys: NeoDeployRead) {
    return gatewayFor(this.db).call(codingSmokeWrites, 'assignedRecord', input, deploys);
  }
  recordSmokeCurrent(
    todoId: string,
    url: string,
    head: string,
    input: CodingSmoke,
    deploys: NeoDeployRead
  ) {
    return gatewayFor(this.db).call(codingSmokeWrites, 'record', todoId, url, head, input, deploys);
  }
  recordSmoke(todoId: string, gate: CodingMergeGate, smoke: CodingSmoke): boolean {
    return (
      this.db
        .prepare(`UPDATE pack_coding_delivery_facts SET smoke_json = ?
      WHERE todo_id = ? AND url = ? AND head = ? AND gate_json = ?`)
        .run(
          JSON.stringify(CodingSmoke.parse(smoke)),
          todoId,
          githubUrlKey(gate.url),
          gate.head,
          JSON.stringify(gate)
        ).changes === 1
    );
  }
  write<K extends 'recordGate' | 'recordSmoke'>(
    method: K,
    ...args: Parameters<CodingDeliveryFactsRepository[K]>
  ): Promise<ReturnType<CodingDeliveryFactsRepository[K]>> {
    return gatewayFor(this.db).run(codingDeliveryWrites, { method, args }) as Promise<
      ReturnType<CodingDeliveryFactsRepository[K]>
    >;
  }
}
export const codingDeliveryWrites = defineRepositoryOp(
  'coding.deliveryWrites',
  'write',
  CodingDeliveryFactsRepository,
  ['recordGate', 'recordSmoke']
);
type Rejection = { accepted: false; reason: string };
type Gate<T> = { value: T } | { reason: Rejection };
const refuse = (reason: string): { reason: Rejection } => ({ reason: { accepted: false, reason } });
export const admitCodingSmoke = (superpipe({})('coding.record-smoke') as PipelineAPI)
  .input(['repo', 'todoId', 'url', 'head', 'input', 'deploys'])
  .pipe(
    (
      repo: CodingDeliveryFactsRepository,
      todoId: string,
      url: string,
      head: string
    ): Gate<CodingDelivery> => {
      const delivery = repo.read(todoId, url, head);
      return delivery ? { value: delivery } : refuse('matching_merge_gate_required');
    },
    ['repo', 'todoId', 'url', 'head'],
    'result:result'
  )
  .pipe((result: CodingDelivery) => result, 'result', 'delivery')
  .pipe(
    (delivery: CodingDelivery, input: CodingSmoke, deploys: NeoDeployRead): Gate<CodingSmoke> => {
      const smoke = CodingSmoke.parse(input),
        gate = delivery.gate;
      if (
        smoke.actor.id !== gate.qa.id ||
        (smoke.actor.kind === 'agent' && smoke.actor.harness !== gate.qa.adapter) ||
        !sameCodingWorkRef(smoke.ref, gate.qa) ||
        sameCodingWorkRef(smoke.ref, gate.write) ||
        (typeof gate.reviewer !== 'string' && sameCodingWorkRef(smoke.ref, gate.reviewer))
      )
        return refuse('independent_qa_required');
      const merged = deploys.prs.find((pr) => githubUrlKey(pr.url) === githubUrlKey(gate.url));
      if (
        !merged?.mergeCommit ||
        merged.head !== gate.head ||
        merged.mergeCommit !== smoke.mergeCommit
      )
        return refuse('matching_merge_commit_required');
      if (smoke.verdict === 'inapplicable')
        return smoke.reason ? { value: smoke } : refuse('inapplicability_reason_required');
      const running = deploys.daemons.find(
        (daemon) =>
          daemon.daemon === smoke.build?.daemon &&
          daemon.commit === smoke.build?.commit &&
          daemon.contains.includes(smoke.mergeCommit)
      );
      if (!running) return refuse('running_build_must_contain_merge');
      return running.desktopApp === undefined ||
        running.desktopAppContains?.includes(smoke.mergeCommit)
        ? { value: smoke }
        : refuse('desktop_app_must_contain_merge');
    },
    ['delivery', 'input', 'deploys'],
    'result:result'
  )
  .pipe((result: CodingSmoke) => result, 'result', 'smoke')
  .pipe(
    (
      repo: CodingDeliveryFactsRepository,
      todoId: string,
      delivery: CodingDelivery,
      smoke: CodingSmoke
    ) => {
      const stored = repo.recordSmoke(todoId, delivery.gate, smoke);
      return stored
        ? { accepted: true }
        : { accepted: false, reason: 'matching_merge_gate_required' };
    },
    ['repo', 'todoId', 'delivery', 'smoke'],
    'result'
  )
  .end('result') as (
  repo: CodingDeliveryFactsRepository,
  todoId: string,
  url: string,
  head: string,
  input: CodingSmoke,
  deploys: NeoDeployRead
) => { accepted: true } | Rejection;

export function recordCodingSmoke(
  ...[repo, ...args]: Parameters<typeof admitCodingSmoke>
): Promise<ReturnType<typeof admitCodingSmoke>> {
  return repo.recordSmokeCurrent(...args);
}
