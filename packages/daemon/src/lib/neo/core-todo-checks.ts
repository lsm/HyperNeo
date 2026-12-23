import { stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { NeoQuestion, NeoTodo, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { ArtifactFileReadRepository } from '../../storage/repositories/artifact-file-read-repository.ts';
import {
  type FiledGoalStepHandoff,
  GoalStepRepository,
} from '../../storage/repositories/goal-step-repository.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { SESSION_REUSE_PREFERENCE } from './session-reuse.ts';
import { neoTodoWaitsOn } from './todo-dependencies.ts';
import type {
  NeoPack,
  NeoTodoCheckPeer,
  NeoTodoCheckResult,
  NeoTodoJudgement,
  NeoTodoWaitResult,
} from './pack-contract.ts';

const Text = z.string().trim().min(1);
const Check = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('worker_response'), params: z.strictObject({}) }),
  z.object({ kind: z.literal('human_confirmed'), params: z.strictObject({ questionId: Text }) }),
  z.object({
    kind: z.literal('evidence'),
    params: z.union([
      z.strictObject({ artifact: Text }),
      z.strictObject({ path: Text.refine(isAbsolute, 'Use an absolute file path') }),
      z.strictObject({ url: Text.url().regex(/^https:\/\//) }),
    ]),
  }),
  z.object({
    kind: z.literal('goal_step'),
    params: z.strictObject({ stepId: Text, doneWhen: Text }),
  }),
]);
type CoreCheck = z.infer<typeof Check>;
const TodoDone = z.object({
  pack: z.literal('core'),
  kind: z.literal('todo_done'),
  params: z.strictObject({ todoId: Text }),
});
const CardAnswered = z.object({
  pack: z.literal('core'),
  kind: z.literal('card_answered'),
  params: z.strictObject({ questionId: Text }),
});
type WaitCard = Pick<NeoQuestion, 'askId' | 'state'> | null;

export function neoCardWaitResult(card: WaitCard, askId: string | undefined, id: string) {
  const url = `card ${id}`;
  if (!card || card.askId !== askId)
    return { url, merged: false as const, reason: 'is not a card of this matter' };
  if (card.state === 'answered') return { url, merged: true as const, event: 'was answered' };
  return card.state === 'open'
    ? ('pending' as const)
    : { url, merged: false as const, reason: 'was withdrawn without an answer' };
}

export type NeoLinkExists = (url: string) => Promise<boolean | null>;
const unmet: NeoTodoCheckResult = { done: false, evidence: null };

function goalStepCheck(filed: FiledGoalStepHandoff | null): NeoTodoCheckResult {
  if (!filed) return unmet;
  return filed.outcome === 'done'
    ? { done: true, evidence: filed.handoff }
    : { ...unmet, failed: filed.handoff };
}

export const WORKER_RESPONSE_EVIDENCE = 'The worker returned a response.';

function sentence(check: CoreCheck): string {
  if (check.kind === 'worker_response') return 'The worker returns a response.';
  if (check.kind === 'human_confirmed') return `The human answers card ${check.params.questionId}.`;
  if (check.kind === 'goal_step') return check.params.doneWhen;
  if ('artifact' in check.params) return `Registered artifact ${check.params.artifact} exists.`;
  return 'url' in check.params
    ? `Link ${check.params.url} exists.`
    : `File ${check.params.path} exists.`;
}

function doneWhen(rule: NeoTodoCheck) {
  const parsed = rule.pack === 'core' ? Check.safeParse(rule) : null;
  return parsed?.success ? sentence(parsed.data) : null;
}

type CheckDraft = Pick<NeoTodo, 'check'> & { id?: string };
const invalid =
  'invalid_core_check: use human_confirmed {questionId}, evidence {path: absolute file path} or evidence {url: https link} (on edit omit the check to keep the current one).';
const admit = (superpipe({})('neo.todo.core-admission') as PipelineAPI)
  .input(['draft', 'peers'])
  .pipe(
    (draft: CheckDraft) => {
      const parsed = draft.check?.pack === 'core' ? Check.safeParse(draft.check) : null;
      return parsed?.success ? { value: parsed.data } : { reason: { refusal: invalid } };
    },
    'draft',
    'result:refusal'
  )
  .pipe(
    (check: CoreCheck, draft: CheckDraft, peers: readonly NeoTodoCheckPeer[]) => {
      const artifact =
        check.kind === 'evidence' && 'artifact' in check.params ? check.params.artifact : null;
      return {
        refusal:
          artifact &&
          !peers.some(
            (peer) =>
              peer.id === draft.id &&
              peer.check?.pack === 'core' &&
              peer.check.kind === 'evidence' &&
              peer.check.params.artifact === artifact
          )
            ? invalid
            : null,
      };
    },
    ['refusal', 'draft', 'peers'],
    'refusal'
  )
  .end('refusal') as (
  draft: CheckDraft,
  peers: readonly NeoTodoCheckPeer[]
) => { refusal: string | null };

const isEvidence = (check: NeoTodoCheck | null | undefined): check is NeoTodoCheck =>
  check?.pack === 'core' && check.kind === 'evidence';

/** @public */
export function neoEvidencePathRefusal(
  check: NeoTodoCheck | null | undefined,
  previous: NeoTodoCheck | null | undefined,
  dataDir: string
): string | null {
  const path = isEvidence(check) ? check.params.path : null;
  if (typeof path !== 'string' || JSON.stringify(check) === JSON.stringify(previous)) return null;
  const inside = relative(dataDir.toLowerCase(), path.toLowerCase());
  return inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)
    ? null
    : `evidence_in_data_dir: ${path} is inside the daemon data directory. Use a persistent location visible to the human.`;
}

export function neoLinkExists(packs: () => readonly NeoPack[]): NeoLinkExists {
  return async (url) => {
    for (const pack of packs()) {
      const known = await pack.linkExists?.(url);
      if (typeof known === 'boolean') return known;
    }
    return null;
  };
}

export const coreTodoPolicy = {
  doneWhen,
  supportsStandaloneCheck: (check: NeoTodoCheck) =>
    check.kind === 'evidence' && ('path' in check.params || 'url' in check.params),
  refuse: (draft: CheckDraft, peers: readonly NeoTodoCheckPeer[] = []) =>
    admit(draft, peers).refusal,
};

export function createCoreTodoPack(db: Database, linkExists: NeoLinkExists): NeoPack {
  const store = new NeoAskTodoRepository(db);
  const artifacts = new ArtifactFileReadRepository(db);
  const steps = new GoalStepRepository(db);
  type Scope = Pick<NeoTodo, 'id' | 'askId' | 'blockedBy' | 'report'> | null;
  async function observe(
    scope: Scope,
    check: Exclude<CoreCheck, { kind: 'goal_step' | 'worker_response' }>
  ): Promise<boolean | null> {
    if (check.kind === 'human_confirmed') {
      const question = store.getQuestion(check.params.questionId);
      return (
        !!scope &&
        !!question &&
        question.askId === scope.askId &&
        question.state === 'answered' &&
        (Array.isArray(question.answer)
          ? question.answer.length > 0
          : typeof question.answer === 'string' && question.answer.trim().length > 0) &&
        question.answeredBy !== null
      );
    }
    if ('url' in check.params) return linkExists(check.params.url);
    if ('artifact' in check.params) {
      const artifact = artifacts.get(check.params.artifact);
      return (
        !!scope &&
        !!artifact &&
        (artifact.context_kind === 'ask'
          ? artifact.context_id === scope.askId
          : artifact.context_id === scope.id)
      );
    }
    return stat(check.params.path).then(
      (file) => file.isFile(),
      () => false
    );
  }
  const checkFact = (superpipe({})('neo.todo.core-check') as PipelineAPI)
    .input(['scope', 'condition'])
    .pipe(
      (condition: NeoTodoCheck | null) => {
        const parsed = condition?.pack === 'core' ? Check.safeParse(condition) : null;
        return parsed?.success ? { value: parsed.data } : { reason: unmet };
      },
      'condition',
      'result:observed'
    )
    .pipe(
      async (scope: Scope, rule: CoreCheck): Promise<NeoTodoCheckResult> => {
        if (rule.kind === 'goal_step')
          return scope
            ? goalStepCheck(await steps.filedHandoff(rule.params.stepId, scope.id))
            : unmet;
        if (rule.kind === 'worker_response')
          return scope?.blockedBy === 'worktree' && scope.report
            ? { done: true, evidence: WORKER_RESPONSE_EVIDENCE }
            : unmet;
        const done = await observe(scope, rule);
        if (done === null)
          return {
            done: false,
            evidence: null,
            failed: `link_unsupported: no installed pack can check ${'url' in rule.params ? rule.params.url : 'this link'}.`,
          };
        return { done, evidence: done ? sentence(rule) : null };
      },
      ['scope', 'observed'],
      'observed'
    )
    .endAsync('observed') as (
    scope: Scope,
    condition: NeoTodoCheck | null
  ) => Promise<NeoTodoCheckResult>;
  const check = (todo: NeoTodo) => checkFact(todo, todo.check);
  const reaches = (from: string, target: string) => {
    const seen = new Set<string>();
    const next = [from];
    for (let id = next.pop(); id !== undefined; id = next.pop()) {
      if (id === target) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const todo = store.getTodo(id);
      const waited = neoTodoWaitsOn(todo);
      next.push(...(todo?.dependsOn ?? []), ...(waited ? [waited] : []));
    }
    return false;
  };
  return {
    id: 'core',
    describe: 'Shared completion checks',
    preferences: {
      sessionReuse: SESSION_REUSE_PREFERENCE,
    },
    instructions: () => null,
    workerTarget: async (todo, target) => ({
      value: todo.check?.kind === 'goal_step' ? target : null,
    }),
    readFacts: check,
    judge: (_todo, facts): NeoTodoJudgement => {
      const result = facts as NeoTodoCheckResult;
      if (result.failed) return { state: 'failed', reason: result.failed };
      return result.done ? { state: 'done', evidence: result.evidence } : { state: 'no_opinion' };
    },
    todos: {
      wait: {
        accepts: (condition, waiter) => {
          if (CardAnswered.safeParse(condition).success) return true;
          const parsed = TodoDone.safeParse(condition);
          const todo = parsed.success ? store.getTodo(parsed.data.params.todoId) : null;
          return !!todo && todo.state !== 'removed' && !reaches(todo.id, waiter);
        },
        read: async (condition, waiter): Promise<NeoTodoWaitResult | null> => {
          const card = CardAnswered.safeParse(condition);
          if (card.success)
            return neoCardWaitResult(
              store.getQuestion(card.data.params.questionId),
              store.getTodo(waiter)?.askId,
              card.data.params.questionId
            );
          const parsed = TodoDone.safeParse(condition);
          if (!parsed.success) return null;
          const id = parsed.data.params.todoId;
          const todo = store.getTodo(id);
          if (todo?.state === 'done') return { url: `todo ${id}`, merged: true, event: 'is done' };
          if (!todo || todo.state === 'removed')
            return { url: `todo ${id}`, merged: false, reason: 'was removed' };
          return reaches(id, waiter)
            ? { url: `todo ${id}`, merged: false, reason: 'waits for this todo in turn' }
            : 'pending';
        },
      },
      schema: () => {},
      writerAdd: true,
      check,
      checkStandalone: (condition) => checkFact(null, condition),
      ...coreTodoPolicy,
    },
  };
}
