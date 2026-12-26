import { neoToolDescription } from '@hyperneo/prompts';
import type { LanguageSetting } from '@hyperneo/shared/types/settings';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { neoMatterInputReads } from '../../storage/repositories/neo-matter-input-worker.ts';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { applyPackPreferenceAnswer } from '../../storage/repositories/pack-preference-answer.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { requireCardAskSession } from './card-ask.ts';
import { currentPlanAttempt } from './todo-follow-up.ts';
import { replaceHumanCard } from './human-card.ts';
import { NEO_TURN_OVERDUE, neoOverdueId } from './daemon-cards.ts';
import { openDaemonCard } from './daemon-card-write.ts';
import { PackPreferenceInput, validatePackPreference } from './preference-operations.ts';
import {
  formatPreferenceChoice,
  formatPreferenceProposal,
  repeatsSettingOption,
} from './preference-proposal.ts';
import { getNeoPackPreference } from './preferences.ts';
import type { NeoPack } from './pack-contract.ts';

const Values = z.array(PackPreferenceInput).min(1).max(20);
const Ask = z
  .object({
    askId: z.string().min(1).optional(),
    todoId: z.string().min(1).optional(),
    replaces: z.string().min(1).optional(),
    requestId: z.string().min(1),
    values: Values.optional(),
    alternatives: z.array(Values).min(2).max(5).optional(),
    hold: z.literal(false).optional(),
  })
  .strict()
  .refine((input) => !input.replaces || !!input.todoId, 'replacement_requires_todo')
  .refine((input) => !input.values !== !input.alternatives, 'values_or_alternatives');
const Result = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({ ok: z.literal(true), questionId: z.string().optional() }),
]);
const Apply = z.object({ questionId: z.string().min(1) }).strict();
const fail = (reason: string) => ({ reason: { ok: false as const, reason } });

function cardLanguage(
  payload: string | null,
  language: LanguageSetting | undefined
): LanguageSetting {
  if (language && language !== 'system') return language;
  const content = payload ? (JSON.parse(payload) as { content?: unknown }).content : '';
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  return /[\u3400-\u9fff]/u.test(text) ? 'zh-Hans' : 'en';
}

export function createPackPreferenceQuestions(
  db: Database,
  store: NeoAskTodoRepository,
  packs: () => readonly NeoPack[],
  language: () => LanguageSetting | undefined,
  refresh: () => Promise<void>,
  rootSession: () => string | undefined
) {
  const ask = (superpipe({})('pack.preferences.ask') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => requireCardAskSession(caller.sessionId ?? rootSession()),
      'caller',
      'result:proposal'
    )
    .pipe((sessionId: string) => sessionId, 'proposal', 'sessionId')
    .pipe(
      (input: z.infer<typeof Ask>) => {
        for (const values of input.alternatives ?? [input.values!]) {
          for (const value of values) {
            const valid = validatePackPreference(value, packs());
            if ('reason' in valid) return { reason: valid.reason };
          }
          const keys = values.map((v) => JSON.stringify([v.pack, v.scope, v.key]));
          if (new Set(keys).size !== keys.length) return fail('duplicate_setting');
        }
        const options = input.alternatives?.map((values) => JSON.stringify(values)) ?? [];
        return new Set(options).size === options.length
          ? { value: input }
          : fail('duplicate_alternative');
      },
      'input',
      'result:proposal'
    )
    .pipe(
      async (input: z.infer<typeof Ask>) => {
        const selected = language();
        const payload =
          input.alternatives && (!selected || selected === 'system')
            ? await gatewayFor(db).call(neoMatterInputReads, 'latestHumanContent')
            : null;
        return cardLanguage(payload, selected);
      },
      'proposal',
      'cardLanguage'
    )
    .pipe(
      (input: z.infer<typeof Ask>, cardLocale: LanguageSetting, sessionId: string) =>
        db.transaction(() => {
          const json = JSON.stringify(
            input.alternatives ? { alternatives: input.alternatives } : input.values
          );
          const prior = db
            .prepare(`SELECT p.question_id, p.values_json, q.state, q.todo_id FROM neo_pack_preference_proposals p
        JOIN neo_questions q ON q.id=p.question_id WHERE p.request_id=?`)
            .get(input.requestId) as
            | { question_id: string; values_json: string; state: string; todo_id: string | null }
            | undefined;
          if (prior) {
            if (prior.values_json !== json || prior.todo_id !== (input.todoId ?? null))
              return { ok: false as const, reason: 'proposal_is_immutable' };
            return prior.state === 'open'
              ? { ok: true as const, questionId: prior.question_id }
              : { ok: false as const, reason: 'question_closed' };
          }
          const questionId = crypto.randomUUID();
          const card = input.alternatives
            ? formatPreferenceChoice(
                input.alternatives,
                packs(),
                cardLocale,
                input.alternatives
                  .flat()
                  .some((entry) => getNeoPackPreference(db, entry.pack, entry.scope, entry.key)),
                input.hold === false
              )
            : formatPreferenceProposal(input.values!, packs(), language());
          if (repeatsSettingOption(card.subject))
            return { ok: false as const, reason: 'duplicate_alternative' };
          const now = Date.now();
          const { todoId, replaces } = input;
          if (todoId) {
            const facts = store.planCheckFacts(todoId, sessionId);
            const attempt = facts && currentPlanAttempt(facts);
            if (
              !facts ||
              !attempt?.outcome ||
              attempt.outcome === 'pass' ||
              (input.askId && input.askId !== facts.ask.id)
            )
              return { ok: false as const, reason: 'plan_check_unavailable' };
            const open = store
              .listQuestions(facts.ask.id)
              .filter(
                (q) =>
                  q.state === 'open' &&
                  (q.todoId === todoId || neoOverdueId(q, NEO_TURN_OVERDUE) === todoId)
              );
            const old = open[0];
            if (
              open.length > 1 ||
              old?.id !== replaces ||
              old?.heldAt ||
              (old &&
                (old.archive ||
                  old.action ||
                  old.confirm ||
                  (old.cause && old.cause !== NEO_TURN_OVERDUE)))
            )
              return { ok: false as const, reason: 'plan_question_changed' };
            const linked = { ...card, todoId, subject: { ...card.subject, attempt: attempt.id } };
            if (old) {
              if (!replaceHumanCard(store, old, questionId, linked, now))
                return { ok: false as const, reason: 'question_closed' };
            } else openDaemonCard(store, questionId, facts.ask.id, linked, now);
          } else openDaemonCard(store, questionId, { sessionId }, card, now);
          db.prepare(`INSERT INTO neo_pack_preference_proposals (question_id, request_id, values_json, question_text)
        VALUES (?, ?, ?, ?)`).run(questionId, input.requestId, json, card.text);
          return { ok: true as const, questionId };
        }, 'immediate')(),
      ['proposal', 'cardLanguage', 'sessionId'],
      'proposal'
    )
    .endAsync('proposal');
  const apply = (superpipe({})('pack.preferences.applyAnswer') as PipelineAPI)
    .input(['input'])
    .pipe(
      async (input: z.infer<typeof Apply>) => {
        const result = applyPackPreferenceAnswer(db, input.questionId);
        if (!result.ok) return result;
        store.settleCardAsk(input.questionId, true, Date.now());
        if (result.applied) await refresh();
        return { ok: true as const };
      },
      'input',
      'outcome'
    )
    .endAsync('outcome');
  return [
    defineOperation({
      name: 'pack.preferences.ask',
      description: neoToolDescription('pack.preferences.ask'),
      inputSchema: Ask,
      resultSchema: Result,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: ask,
    }),
    defineOperation({
      name: 'pack.preferences.applyAnswer',
      description: neoToolDescription('pack.preferences.applyAnswer'),
      inputSchema: Apply,
      resultSchema: Result,
      policy: { safetyClass: 'mutate' },
      execute: apply,
    }),
  ];
}
