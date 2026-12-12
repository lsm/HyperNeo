import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { NEO_STANDING_RULE_MAX_CHARS, neoStandingRules } from '@hyperneo/shared/types/settings';
import { applyNeoRuleAnswer } from '../../storage/repositories/neo-rule-answer.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { requireCardAskSession } from './card-ask.ts';
import { openDaemonCard } from './daemon-card-write.ts';
import { planNeoRuleEdit } from './saved-rules.ts';
import { neoRuleProposalCard } from './rule-proposal-text.ts';
import type { NeoService } from './service.ts';

const Rule = z.string().trim().min(1).max(NEO_STANDING_RULE_MAX_CHARS);
const Edit = z
  .object({
    add: z.array(Rule).optional(),
    remove: z.array(Rule).optional(),
  })
  .strict();
const Ask = Edit.extend({
  askId: z.string().min(1).optional(),
  requestId: z.string().min(1),
}).strict();
const Result = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({ ok: z.literal(true), questionId: z.string().optional() }),
]);
const Apply = z.object({ questionId: z.string().min(1) }).strict();

export function createNeoRuleQuestions(service: NeoService) {
  const db = service.db.getDatabase();
  const store = service.todos;
  const ask = (superpipe({})('neo.rule.ask') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) =>
        requireCardAskSession(caller.sessionId ?? service.repo.defaultBinding()?.sessionId),
      'caller',
      'result:proposal'
    )
    .pipe(
      (input: z.infer<typeof Ask>, sessionId: string) =>
        db.transaction(() => {
          const edit = Edit.parse({ add: input.add, remove: input.remove });
          const prior = db
            .prepare(`SELECT p.question_id, p.edit_json, q.state FROM neo_rule_proposals p
        JOIN neo_questions q ON q.id=p.question_id WHERE p.request_id=?`)
            .get(input.requestId) as
            | { question_id: string; edit_json: string; state: string }
            | undefined;
          if (prior) {
            const stored = JSON.parse(prior.edit_json) as z.infer<typeof Edit> & {
              requestedAdd?: string[];
            };
            const request = { add: stored.requestedAdd ?? stored.add, remove: stored.remove };
            if (JSON.stringify(request) !== JSON.stringify(edit))
              return { ok: false as const, reason: 'proposal_is_immutable' };
            return prior.state === 'open'
              ? { ok: true as const, questionId: prior.question_id }
              : { ok: false as const, reason: 'question_closed' };
          }
          const current = neoStandingRules(service.db.getGlobalSettings().neo);
          const valid = planNeoRuleEdit(current, edit);
          if ('reason' in valid) return valid.reason;
          if (!valid.added.length && !edit.remove?.length)
            return { ok: false as const, reason: 'no_rule_changes' };
          const proposal =
            valid.added.length === (edit.add?.length ?? 0)
              ? edit
              : { ...edit, add: valid.added, requestedAdd: edit.add };
          const questionId = crypto.randomUUID();
          const card = neoRuleProposalCard(current, proposal);
          openDaemonCard(store, questionId, { sessionId }, card, Date.now());
          db.prepare(`INSERT INTO neo_rule_proposals (question_id, request_id, edit_json, question_text)
        VALUES (?, ?, ?, ?)`).run(questionId, input.requestId, JSON.stringify(proposal), card.text);
          return { ok: true as const, questionId };
        }, 'immediate')(),
      ['input', 'proposal'],
      'proposal'
    )
    .endAsync('proposal');
  const apply = (superpipe({})('neo.rule.applyAnswer') as PipelineAPI)
    .input(['input'])
    .pipe(
      (input: z.infer<typeof Apply>) => {
        const result = applyNeoRuleAnswer(db, input.questionId);
        if (result.ok) store.settleCardAsk(input.questionId, true, Date.now());
        return result;
      },
      'input',
      'outcome'
    )
    .pipe(
      (result: ReturnType<typeof applyNeoRuleAnswer>) => {
        if (result.ok && result.changed) {
          service.publishSettings?.(service.db.getGlobalSettings());
          service.notifyChanged();
          void service.rulesChanged();
        }
        return result.ok ? { ok: true as const } : result;
      },
      'outcome',
      'outcome'
    )
    .endAsync('outcome');
  return [
    defineOperation({
      name: 'neo.rule.ask',
      description: neoToolDescription('neo.rule.ask'),
      inputSchema: Ask,
      resultSchema: Result,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: ask,
    }),
    defineOperation({
      name: 'neo.rule.applyAnswer',
      description: neoToolDescription('neo.rule.applyAnswer'),
      inputSchema: Apply,
      resultSchema: Result,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: apply,
    }),
  ];
}
