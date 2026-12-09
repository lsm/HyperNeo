import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import {
  readAnswerDelivery,
  type AnswerDeliveryReads,
} from '../../storage/repositories/neo-refresh-reads.ts';
import { WorkDeliverySchema } from '../drivers/types.ts';
import { driverWorkCaller } from './driver-work.ts';
import { WorkStatusResultSchema } from '../drivers/work-operations.ts';
import { ReadWorkInputSchema, ReadWorkResultSchema } from '../drivers/read-operation.ts';
import { neoDerivedId } from './derived-id.ts';
import {
  NEO_DAEMON_CAUSES,
  neoDaemonCardChoice,
  neoDaemonCardActionRelevant,
  planNeoDaemonCardActions,
} from './daemon-cards.ts';
import { neoQuestionAnsweredNote } from './question-operations.ts';
import type { NeoService } from './service.ts';
import { neoTodoCovered } from './todo-state.ts';
import type { NeoTodoRunnerDeps } from './todo-runner.ts';

type Route = ReturnType<NeoAskTodoRepository['questionAnswers']['pending']>[number];
const Sent = z.object({ ok: z.literal(true), value: WorkDeliverySchema });
const Refused = z.object({ ok: z.literal(false), reason: z.string() });
const ArchiveRefused = Refused.extend({ detail: z.string().optional() });
const NotSent = z.union([
  z.object({ ok: z.literal(false), notSent: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    reason: z.enum([
      'not_open',
      'not_found',
      'unsupported',
      'not_supported',
      'unknown_adapter',
      'busy',
    ]),
  }),
]);

const applyingCards = new Set<string>();
const applyingWorkerCards = new Map<string, Promise<void>>();

function workerAnswerNote(question: NeoQuestion, note: string): string {
  if (question.answeredBy !== 'button') return note;
  if (question.kind === 'reply') return `${note}\nThe human submitted the reply on the card.`;
  const label =
    question.kind === 'yesno'
      ? ((question.answer === 'yes' ? question.yesLabel : question.noLabel) ?? question.answer)
      : [question.answer].flat().join(', ');
  return label
    ? `${note}\nThe human pressed ${label} on the card.`
    : `${note}\nThe human submitted the card without selecting an option.`;
}

export function planNeoArchiveCardActions(card: NeoQuestion) {
  return card.state === 'answered' &&
    card.answeredBy === 'button' &&
    !card.actionsAppliedAt &&
    card.options?.length === 1 &&
    [card.answer].flat().join('\n') === card.options[0]
    ? (card.archive?.refs ?? [])
    : [];
}

const unappliedDaemonCards = (cards: AnswerDeliveryReads['cards']) =>
  cards.flatMap((card) =>
    card?.state === 'answered' &&
    !card.actionsAppliedAt &&
    (NEO_DAEMON_CAUSES.includes(card.cause ?? '') || card.archive)
      ? [card.id]
      : []
  );

const routeStep = (card: NeoQuestion | null, questionId?: string) =>
  card?.action
    ? questionId
      ? ('skip' as const)
      : ('worker' as const)
    : !card || !neoDaemonCardChoice(card)
      ? ('deliver' as const)
      : ('card-action' as const);

export function createNeoQuestionAnswerDelivery(
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  invoke: NeoTodoRunnerDeps['invoke'],
  tell: NeoService['deliverForward'],
  warn: (error: unknown) => void,
  applyWorkerAction?: (card: NeoQuestion) => Promise<void>,
  read: (questionId?: string) => AnswerDeliveryReads | Promise<AnswerDeliveryReads> = (
    questionId
  ) => readAnswerDelivery(store, questionId)
) {
  const scope = (route: Route) => {
    const todo = store.getTodo(route.todoId);
    const ask = todo && store.getMatter(todo.askId);
    const assigned = sessions.readRef(route.todoId);
    const ref = route.sourceSession;
    return todo &&
      ['todo', 'doing', 'blocked'].includes(todo.state) &&
      todo.blockedBy !== 'held' &&
      todo.blockedBy !== 'waiting' &&
      !neoTodoCovered(todo, store.todoCards(todo)) &&
      ask?.status === 'open' &&
      assigned?.adapter === ref.adapter &&
      assigned.id === ref.id &&
      assigned.daemon === ref.daemon
      ? { value: { route, ask, ref } }
      : { reason: false };
  };
  const deliver = (superpipe({})('neo.question.deliverAnswer') as PipelineAPI)
    .input(['route'])
    .pipe(scope, 'route', 'result:outcome')
    .pipe(
      (plan: { route: Route; ask: { sessionId: string }; ref: Route['sourceSession'] }) => {
        const key = neoDerivedId(
          JSON.stringify([plan.route.id, plan.ref.adapter, plan.ref.id, plan.ref.daemon])
        );
        const question = store.getQuestion(plan.route.questionId)!;
        const note = neoQuestionAnsweredNote(question);
        const marker = `[worker-answer:${key}]`;
        const marked = (body: string) =>
          plan.ref.adapter === 'hyperneo' ? `${body}\n${marker}` : `${marker}\n${body}`;
        return {
          ...plan,
          key,
          note,
          text: marked(workerAnswerNote(question, note)),
          legacyText: marked(note),
        };
      },
      'outcome',
      'delivery'
    )
    .pipe(
      async (delivery: {
        route: Route;
        ask: { sessionId: string };
        ref: Route['sourceSession'];
        key: string;
        note: string;
        text: string;
        legacyText: string;
      }) => {
        const { route, ask, ref, key, note, text, legacyText } = delivery;
        const caller = driverWorkCaller({ originSessionId: ask.sessionId });
        if (route.answeredBy !== 'chat')
          await tell(
            ask.sessionId,
            `neo-question:${route.questionId}`,
            note,
            ask.sessionId,
            'event'
          );
        const queued = route.receipt
          ? await sessions.inputs.queuedFor(route.todoId, [text, legacyText], ref)
          : null;
        if (queued) {
          if (!queued.outcome) return false;
          if ('failure' in queued.outcome) {
            if (NotSent.safeParse({ ok: false, ...queued.outcome }).success) {
              store.questionAnswers.retry(route.id, key);
              return false;
            }
          } else if (!queued.outcome.delivery?.unconfirmed) {
            return store.questionAnswers.accept(route.id, key, Date.now(), key);
          }
        }
        if ('reason' in scope(route)) return false;
        const claimed = store.questionAnswers.claim(route.id, key);
        let receipt: string | null = null;
        if (claimed || (ref.adapter === 'hyperneo' && !queued)) {
          const result = await invoke(caller, 'work.send', {
            ref,
            message: text,
            todoId: route.todoId,
            idempotencyKey: key,
          });
          const value = result.kind === 'completed' ? result.value : null;
          const sent = Sent.safeParse(value);
          if (sent.success && !sent.data.value.unconfirmed && !sent.data.value.inputId)
            receipt = key;
          else if (NotSent.safeParse(value).success) store.questionAnswers.retry(route.id, key);
        } else if (
          ref.adapter === 'hyperneo' ||
          !ReadWorkInputSchema.safeParse({
            sessionId: ref.id,
            input: { adapter: ref.adapter, marker: `[worker-answer:${key}]` },
          }).success
        ) {
          const marker = `[worker-answer:${key}]`;
          const result = await invoke(caller, 'work.status', {
            ref,
            since: Math.max(0, (route.attemptedAt ?? route.answeredAt ?? 0) - 1),
          });
          const status = WorkStatusResultSchema.safeParse(
            result.kind === 'completed' ? result.value : null
          );
          if (
            status.success &&
            status.data.ok &&
            status.data.value.ref.adapter === ref.adapter &&
            status.data.value.ref.id === ref.id &&
            status.data.value.recentInputs?.some(
              (input) =>
                input.text.split(/\s/, 1)[0] === marker ||
                (ref.adapter === 'hyperneo' && input.text.endsWith(`\n${marker}`))
            )
          )
            receipt = key;
        } else {
          const marker = `[worker-answer:${key}]`;
          const result = await invoke(caller, 'work.read', {
            sessionId: ref.id,
            ...(ref.daemon ? { daemon: ref.daemon } : {}),
            input: { adapter: ref.adapter, marker },
          });
          const read = ReadWorkResultSchema.safeParse(
            result.kind === 'completed' ? result.value : null
          );
          if (
            read.success &&
            read.data.ok &&
            read.data.value.sessionId === ref.id &&
            read.data.value.matchedInput?.adapter === ref.adapter &&
            read.data.value.matchedInput.marker === marker &&
            read.data.value.turns.some(
              (turn) =>
                turn.role === 'user' &&
                (turn.text === marker || turn.text.startsWith(`${marker}\n`))
            )
          )
            receipt = key;
        }
        return receipt !== null && store.questionAnswers.accept(route.id, receipt, Date.now(), key);
      },
      'delivery',
      'outcome'
    )
    .endAsync('outcome') as (route: Route) => Promise<boolean>;
  const apply = async (card: NeoQuestion) => {
    if (card.askId === undefined) return;
    const [picked] = [card.answer].flat();
    for (const action of planNeoDaemonCardActions(card, store.listFamilyTodos(card.askId))) {
      const todo = store.getTodo(action.todoId);
      const ask = todo && store.getMatter(todo.askId);
      if (!ask) continue;
      const outcome = await invoke(
        driverWorkCaller({ originSessionId: ask.sessionId }),
        action.name,
        action.input
      ).catch((error: unknown) => ({ kind: 'failed' as const, message: String(error) }));
      const refused = Refused.safeParse(outcome.kind === 'completed' ? outcome.value : null);
      const reason = refused.success
        ? refused.data.reason
        : outcome.kind === 'failed'
          ? outcome.message
          : null;
      if (
        reason &&
        neoDaemonCardActionRelevant(
          card.cause,
          store.getTodo(todo.id) ?? todo,
          store.listFamilyTodos(todo.askId)
        )
      )
        await tell(
          ask.sessionId,
          `neo-card-refused:${card.id}:${action.todoId}`,
          `The human answered "${picked}" on the card for "${todo.title}", but ${action.name} was refused: ${reason}. Settle the todo or ask the human again.`,
          ask.sessionId,
          'event'
        );
    }
    store.markCardActionsApplied(card.id, Date.now());
  };
  const applyArchive = async (card: NeoQuestion) => {
    const ask = store.getMatter(card.askId);
    if (!ask) return;
    const lines: string[] = [];
    for (const ref of planNeoArchiveCardActions(card)) {
      const outcome = await invoke(
        driverWorkCaller({ originSessionId: ask.sessionId }),
        'neo.session.archive',
        { ref, questionId: card.id }
      ).catch((error: unknown) => ({ kind: 'failed' as const, message: String(error) }));
      const refused = ArchiveRefused.safeParse(outcome.kind === 'completed' ? outcome.value : null);
      const reason =
        outcome.kind === 'failed'
          ? outcome.message
          : refused.success
            ? [refused.data.reason, refused.data.detail].filter(Boolean).join(': ')
            : null;
      lines.push(`- ${ref.adapter}:${ref.id}: ${reason ? `refused (${reason})` : 'archived'}`);
    }
    if (lines.length)
      await tell(
        ask.sessionId,
        `neo-archive-card:${card.id}`,
        `The human approved the archive card "${card.text}".\n${lines.join('\n')}`,
        ask.sessionId,
        'event'
      );
    store.markCardActionsApplied(card.id, Date.now());
  };
  const applyWorker = (card: NeoQuestion) => {
    if (!applyWorkerAction) return;
    const applying = applyingWorkerCards.get(card.id);
    if (applying) return applying;
    const pending = applyWorkerAction(card)
      .catch(warn)
      .finally(() => applyingWorkerCards.delete(card.id));
    applyingWorkerCards.set(card.id, pending);
    return pending;
  };
  return async (questionId?: string) => {
    const { cards, pending } = await read(questionId);
    if (questionId && cards[0]?.action) await applyWorker(cards[0]);
    for (const id of new Set(unappliedDaemonCards(cards))) {
      if (applyingCards.has(id)) continue;
      applyingCards.add(id);
      try {
        const card = store.getQuestion(id);
        if (card && !card.actionsAppliedAt)
          await (card.archive ? applyArchive(card) : apply(card)).catch(warn);
      } finally {
        applyingCards.delete(id);
      }
    }
    for (const { route, card } of pending) {
      const step = routeStep(card, questionId);
      if (step === 'worker') await applyWorker(card!);
      else if (step === 'deliver') await deliver(route).catch(warn);
      else if (step === 'card-action' && store.getTodo(route.todoId)?.state !== 'blocked')
        store.questionAnswers.accept(route.id, 'card-action', Date.now());
    }
  };
}
