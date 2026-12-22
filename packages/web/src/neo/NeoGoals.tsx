import superpipe, { type PipelineAPI } from 'superpipe';
import type { GoalReadingSource } from '@hyperneo/shared';
import type { NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import type { OperationName } from '@hyperneo/shared/types/operation-names';
import { type MatterEntry, fromMatterOwner } from './matter-client.ts';
import { memo } from 'preact/compat';
import type { Ref } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Dropdown } from '../components/ui/Dropdown.tsx';
import { useActivityRefresh } from '../hooks/useActivityRefresh.ts';
import { connectionManager } from '../lib/connection-manager.ts';
import { invokeOperation, requireAccepted, type OperationRejection } from '../lib/operations.ts';
import { locale, t } from '../lib/i18n/index.ts';
import { NeoClampedText } from './NeoClampedText.tsx';
import { type CardAnswer, QuestionBox } from './NeoAskTodos.tsx';
import { neoCardClass, NeoMoreIcon, neoPlainClass } from './NeoCardParts.tsx';
import { neoNow, neoRelativeTime } from './neo-time.ts';
import {
  type GoalQuestion,
  type GoalRound,
  type GoalStep,
  type GoalState,
  type GoalRow,
  type Group,
  type Dot,
  openQuestions,
  openSteps,
  groupOf,
  statusOf,
} from './goal-status.ts';
import { NeoWorkEmpty } from './NeoWorkEmpty.tsx';

type Open = (id: string) => void;
type Answer = {
  disabled?: boolean;
  onAnswer?: (questionId: string, answer: CardAnswer) => Promise<void> | void;
  onReply?: (question: NeoQuestionEntry) => void;
};
async function read<T>(name: OperationName, input: unknown): Promise<T> {
  return requireAccepted(
    await invokeOperation<T | OperationRejection>(await connectionManager.getHub(), name, input)
  );
}

async function readCard(question: GoalQuestion): Promise<NeoQuestionEntry | null> {
  const id = question.cardId ?? question.id;
  const result = await invokeOperation<{ ok: true; entry: MatterEntry } | { ok: false }>(
    await connectionManager.getHub(),
    'neo.matter.read',
    { questionId: id }
  );
  if (!result.ok) return null;
  const card = result.entry.questions.find(
    (card) => card.id === id && card.state === 'open' && !card.heldAt
  );
  return card ? fromMatterOwner(card) : null;
}

async function readCards(state: GoalState) {
  const next = state.summary?.next;
  if (next && next.kind !== 'needs_answer') return [];
  const questions = openQuestions(state);
  if (next?.kind === 'needs_answer')
    questions.sort((a, b) => Number(b.cardId === next.cardId) - Number(a.cardId === next.cardId));
  const cards = await Promise.all(questions.map(readCard));
  return cards.filter((card) => card !== null);
}

type LinkedGoal = { accepted: true; goal: SessionGoal } | OperationRejection;
const readRows = (superpipe({})('neo-goal-rows') as PipelineAPI)
  .input(['sessionId', 'linkedId'])
  .pipe(
    async (sessionId: string, linkedId: string | undefined) =>
      linkedId
        ? invokeOperation<LinkedGoal>(await connectionManager.getHub(), 'goal.session.get', {
            ownerSessionId: sessionId,
            goalId: linkedId,
          })
        : null,
    ['sessionId', 'linkedId'],
    'linked'
  )
  .pipe(
    async (sessionId: string, linked: LinkedGoal | null) => {
      if (linked && (linked.accepted || linked.reason !== 'goal_not_found'))
        return [requireAccepted(linked).goal];
      const { goals } = await read<{ goals: SessionGoal[] }>('goal.session.list', {
        ownerSessionId: sessionId,
        includeClosed: true,
      });
      return goals;
    },
    ['sessionId', 'linked'],
    'goals'
  )
  .pipe(
    (goals: SessionGoal[]) =>
      Promise.all(
        goals.map(async (goal) => {
          const state = await read<GoalState>('goal.state.get', { goalId: goal.id });
          return { goal, state, cards: await readCards(state) };
        })
      ),
    'goals',
    'rows'
  )
  .endAsync('rows') as (sessionId: string, linkedId?: string) => Promise<GoalRow[]>;

async function readShownCards(rows: GoalRow[]) {
  return Promise.all(
    rows.map(async (row) => {
      if (!openQuestions(row.state).length) return row;
      const state = row.state.summary
        ? await read<GoalState>('goal.state.get', { goalId: row.goal.id })
        : row.state;
      return { ...row, state, cards: await readCards(state) };
    })
  );
}

function keepUnchanged(current: GoalRow[], next: GoalRow[]) {
  const before = new Map(current.map((row) => [row.goal.id, row]));
  return next.map((row) => {
    const was = before.get(row.goal.id);
    return was && JSON.stringify(was) === JSON.stringify(row) ? was : row;
  });
}
function decisionTime({ state, cards }: GoalRow) {
  const next = state.summary?.next;
  return (
    (next?.kind === 'needs_answer'
      ? state.questions.find((q) => q.id === next.questionId)
      : state.questions.find((q) => (q.cardId ?? q.id) === cards[0]?.id)
    )?.askedAt ?? 0
  );
}
const order: Record<Group, (a: GoalRow, b: GoalRow) => number> = {
  needs: (a, b) => decisionTime(a) - decisionTime(b),
  progress: (a, b) => b.goal.updatedAt - a.goal.updatedAt,
  paused: (a, b) => b.goal.updatedAt - a.goal.updatedAt,
  finished: (a, b) =>
    (b.goal.completedAt ?? b.goal.updatedAt) - (a.goal.completedAt ?? a.goal.updatedAt),
};

function when(at: number) {
  return neoRelativeTime(at, neoNow.value, locale.value)?.label ?? '';
}

function metaOf(row: GoalRow, page = false): string {
  const { next, reading } = row.state.summary ?? {};
  const remaining = next?.kind === 'needs_answer' ? next.remaining : row.cards.length - 1;
  const more =
    !page && groupOf(row) === 'needs' && remaining > 0
      ? t('goals.status.more', { n: remaining })
      : '';
  return [reading?.endedAt && when(reading.endedAt), more].filter(Boolean).join(' · ');
}

function GoalDot({ dot }: { dot?: Dot }) {
  if (!dot) return null;
  const color = dot === 'working' ? 'bg-success' : dot === 'deciding' ? 'bg-accent' : 'bg-fg-faint';
  return (
    <span
      data-testid="goal-dot"
      data-working={dot === 'working' ? 'true' : 'false'}
      aria-hidden="true"
      class={`mr-1.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full align-middle ${color}`}
    />
  );
}

function StatusLine({ row }: { row: GoalRow }) {
  const status = statusOf(row);
  const summary = row.state.summary;
  return (
    <>
      {summary?.reading?.observed ? (
        <p class="break-words text-sm font-medium text-fg">{summary.reading.observed}</p>
      ) : (
        row.goal.status === 'active' && (
          <p class="text-xs text-fg-muted">
            {t(summary ? 'goals.status.unmeasured' : 'goals.status.limited')}
          </p>
        )
      )}
      {status && (
        <p class="break-words text-xs text-fg">
          <GoalDot dot={status.dot} />
          {status.label ? (
            <span class="font-semibold text-accent">{status.text}</span>
          ) : (
            status.text
          )}
        </p>
      )}
    </>
  );
}

function GoalCards({ cards, answer }: { cards: NeoQuestionEntry[]; answer: Answer }) {
  if (!cards.length) return null;
  return (
    <div data-goal-cards>
      {cards.map((question) => (
        <QuestionBox
          key={question.id}
          question={question}
          anchored={false}
          disabled={answer.disabled || !answer.onAnswer}
          onAnswer={(value) => answer.onAnswer?.(question.id, value)}
          onReply={answer.onReply && (() => answer.onReply!(question))}
        />
      ))}
    </div>
  );
}

const GoalListRow = memo(function GoalListRow({
  buttonRef,
  row,
  onOpen,
  answer,
}: {
  buttonRef?: Ref<HTMLButtonElement>;
  row: GoalRow;
  onOpen: (id: string) => void;
  answer: Answer;
}) {
  const needs = groupOf(row) === 'needs';
  return (
    <article
      data-neo-goal={row.goal.id}
      class={`${neoCardClass} ${needs ? 'border-warning/30 bg-warning/10' : ''} space-y-0.5 px-3.5 py-3`}
    >
      <button
        type="button"
        ref={buttonRef}
        aria-label={t('goals.openGoal', { title: row.goal.title })}
        class="flex w-full items-start justify-between gap-2 text-left"
        onClick={() => onOpen(row.goal.id)}
      >
        <span class="break-words text-sm font-semibold text-fg">{row.goal.title}</span>
        <span aria-hidden="true" class="text-fg-faint">
          ›
        </span>
      </button>
      <StatusLine row={row} />
      {needs && <GoalCards cards={row.cards.slice(0, 1)} answer={answer} />}
      <p class="text-xs text-fg-muted">{metaOf(row)}</p>
    </article>
  );
});

const groupLabels: Record<Exclude<Group, 'finished'>, Parameters<typeof t>[0]> = {
  needs: 'goals.group.needs',
  progress: 'goals.group.progress',
  paused: 'goals.group.paused',
};

function GoalGroups({
  returnId,
  rows,
  onOpen,
  answer,
}: {
  returnId: string | null;
  rows: GoalRow[];
  onOpen: (id: string) => void;
  answer: Answer;
}) {
  const target = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    target.current?.focus();
  }, []);
  const by = (group: Group) => rows.filter((row) => groupOf(row) === group).sort(order[group]);
  const finished = by('finished');
  const [finishedOpen, setFinishedOpen] = useState(() =>
    finished.some((row) => row.goal.id === returnId)
  );
  const showRow = (row: GoalRow) => (
    <GoalListRow
      key={row.goal.id}
      buttonRef={row.goal.id === returnId ? target : undefined}
      row={row}
      onOpen={onOpen}
      answer={answer}
    />
  );
  const active = (['needs', 'progress', 'paused'] as const).filter((group) => by(group).length);
  return (
    <>
      {!active.length && (
        <NeoWorkEmpty icon="spark" title={t('goals.empty')} hint={t('goals.emptyHint')} />
      )}
      {active.map((group) => {
        const label = `${t(groupLabels[group])} · ${by(group).length}`;
        return (
          <section key={group} aria-label={label} class="mt-3 space-y-2">
            <h3 class="text-[11px] font-semibold uppercase tracking-wide text-fg-muted">{label}</h3>
            {by(group).map(showRow)}
          </section>
        );
      })}
      {finished.length > 0 && (
        <section
          aria-label={t('goals.group.finished', { n: finished.length })}
          class="mt-3 space-y-2"
        >
          <button
            type="button"
            aria-expanded={finishedOpen}
            class="text-xs text-fg-muted hover:text-fg"
            onClick={() => setFinishedOpen(!finishedOpen)}
          >
            <span aria-hidden="true">{finishedOpen ? '▾ ' : '▸ '}</span>
            {t('goals.group.finished', { n: finished.length })}
          </button>
          {finishedOpen && finished.map(showRow)}
        </section>
      )}
    </>
  );
}

const sectionHead = 'text-[11px] font-semibold uppercase tracking-wide text-fg-muted';

function roundLine(round: GoalRound, state: GoalState, next: GoalRound | undefined): string {
  if (round.outcome === 'step') {
    const n = state.steps.filter((step) => step.roundId === round.id).length;
    return t(n === 1 ? 'goals.history.started1' : 'goals.history.started', { n });
  }
  if (round.outcome === 'ask') {
    const asked = state.questions.find(
      (q) => q.askedAt >= round.startedAt && (!next || q.askedAt < next.startedAt)
    );
    if (!asked) return t('goals.history.asked');
    return `${t('goals.history.askedYou')} ${asked.text}${asked.answer ? ` → ${asked.answer}` : ''}`;
  }
  if (round.outcome === 'wait') {
    const reason = round.note.split('\nWaiting: ').at(1);
    return reason ? `${t('goals.history.waitedOn')} ${reason}` : t('goals.history.waited');
  }
  if (round.outcome === 'complete') return t('goals.status.completed');
  if (round.outcome === 'none') return t('goals.history.none');
  return t('goals.status.deciding');
}

function SettledStep({ step }: { step: GoalStep }) {
  const [open, setOpen] = useState(false);
  const label = `${step.title} · ${t(step.status === 'settled' && step.outcome ? `goals.step.${step.outcome}` : step.working ? 'goals.step.working' : 'goals.step.open')}`;
  return (
    <li>
      {step.status === 'settled' ? (
        <button
          type="button"
          aria-expanded={open}
          class="text-left hover:text-fg"
          onClick={() => setOpen(!open)}
        >
          <GoalDot dot={step.working ? 'working' : 'idle'} />
          {label}
        </button>
      ) : (
        <span>
          <GoalDot dot={step.working ? 'working' : 'idle'} />
          {label}
        </span>
      )}
      {open && step.handoff && (
        <p class="ml-3 mt-0.5 whitespace-pre-wrap break-words text-fg-muted">{step.handoff}</p>
      )}
    </li>
  );
}

function History({ state }: { state: GoalState }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  if (!state.rounds.length) return null;
  return (
    <section aria-label={t('goals.history')} class="space-y-1">
      <h4 class={sectionHead}>{t('goals.history')}</h4>
      <ul class="divide-y divide-line border-t border-line">
        {state.rounds.map((round, index) => {
          const open = expanded === round.id;
          const steps = state.steps.filter((step) => step.roundId === round.id);
          const note = round.note.split('\nWaiting: ')[0];
          return (
            <li key={round.id} class="py-1.5 text-xs">
              <button
                type="button"
                aria-expanded={open}
                class="flex w-full items-baseline gap-3 text-left"
                onClick={() => setExpanded(open ? null : round.id)}
              >
                <span class="shrink-0 text-fg-muted">
                  <span aria-hidden="true">{open ? '▾ ' : '▸ '}</span>
                  {t('goals.round', { n: round.number })}
                </span>
                <span class="min-w-0 flex-1 break-words text-fg">
                  {roundLine(round, state, state.rounds[index - 1])}
                </span>
                <span class="shrink-0 text-fg-faint">{when(round.startedAt)}</span>
              </button>
              {open && (
                <div class="ml-16 mt-1 space-y-1 text-fg-soft">
                  {note && <p class="whitespace-pre-wrap break-words">{note}</p>}
                  {steps.length > 0 && (
                    <ul class="space-y-0.5 border-l border-line pl-2">
                      {steps.map((step) => (
                        <SettledStep key={step.id} step={step} />
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function StepReports({
  row,
  roundId,
  onOpenTodo,
}: {
  row: GoalRow;
  roundId: string;
  onOpenTodo?: Open;
}) {
  const [expanded, setExpanded] = useState(false);
  const [reports, setReports] = useState<GoalReadingSource[] | 'loading' | 'failed'>();
  const load = async () => {
    setReports('loading');
    try {
      const state = await read<GoalState>('goal.state.get', {
        goalId: row.goal.id,
        includeSources: true,
      });
      const reading = state.summary?.reading;
      setReports(reading?.roundId === roundId && reading.sources ? reading.sources : 'failed');
    } catch {
      setReports('failed');
    }
  };
  return (
    <div class="text-xs text-fg-muted">
      <button
        type="button"
        class="min-h-11 rounded-md py-2 text-accent hover:underline focus-visible:outline-accent"
        aria-expanded={expanded}
        onClick={() => {
          setExpanded(!expanded);
          if (!reports) void load();
        }}
      >
        {t('goals.reports')} <span aria-hidden="true">{expanded ? '▴' : '▾'}</span>
      </button>
      {expanded && (
        <div aria-live="polite" class="mt-2 space-y-3">
          {reports === 'loading' && t('goals.loading')}
          {reports === 'failed' && (
            <p>
              {t('goals.reportsFailed')}{' '}
              <button type="button" class="text-accent hover:underline" onClick={() => void load()}>
                {t('chat.retry')}
              </button>
            </p>
          )}
          {Array.isArray(reports) &&
            (reports.length === 0
              ? t('goals.noReports')
              : reports.map((report) => {
                  const step = row.state.steps.find((item) => item.id === report.stepId);
                  const date = new Date(report.at).toLocaleString(locale.value, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  });
                  return (
                    <div key={report.seq} class="space-y-1 border-l-2 border-line pl-3">
                      {step && <div class="break-words font-medium text-fg">{step.title}</div>}
                      <div>
                        {date} · {t(`goals.step.${report.outcome}`)}
                      </div>
                      <p class="whitespace-pre-wrap break-words text-sm text-fg">
                        {report.handoff}
                      </p>
                      {step?.sinkRef && onOpenTodo && (
                        <button
                          type="button"
                          aria-label={`${t('goals.openTodo')} — ${step.title}`}
                          class="py-2 text-accent hover:underline"
                          onClick={() => onOpenTodo(step.sinkRef!)}
                        >
                          {t('goals.openTodo')}
                        </button>
                      )}
                    </div>
                  );
                }))}
        </div>
      )}
    </div>
  );
}

function GoalPage({
  row,
  onBack,
  onChanged,
  answer,
  onOpenTodo,
}: {
  row: GoalRow;
  onBack: () => void;
  onChanged: () => void;
  answer: Answer;
  onOpenTodo?: Open;
}) {
  const { goal, state } = row;
  const [error, setError] = useState('');
  const open = openSteps(state);
  const needs = groupOf(row) === 'needs';
  const setStatus = async (status: SessionGoal['status']) => {
    setError('');
    try {
      await read('goal.session.update', {
        ownerSessionId: goal.ownerSessionId,
        goalId: goal.id,
        status,
      });
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('goals.failed'));
    }
  };
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus();
  }, [goal.id]);
  const closed = goal.status === 'completed' || goal.status === 'archived';
  return (
    <div class="mt-2 space-y-4 text-sm" data-neo-goal-page={goal.id}>
      <div class="space-y-1">
        <button
          type="button"
          aria-label={t('goals.back')}
          class="text-xs text-accent hover:underline"
          onClick={onBack}
        >
          ‹ {t('goals.title')}
        </button>
        <div class="flex items-start justify-between gap-2">
          <h3 ref={heading} tabIndex={-1} class="break-words text-base font-semibold text-fg">
            {goal.title}
          </h3>
          {!closed && (
            <Dropdown
              position="right"
              trigger={
                <button type="button" aria-label={t('goals.actions')} class={neoPlainClass}>
                  <NeoMoreIcon />
                </button>
              }
              items={[
                goal.status === 'paused'
                  ? { label: t('goals.resume'), onClick: () => void setStatus('active') }
                  : { label: t('goals.pause'), onClick: () => void setStatus('paused') },
                { label: t('goals.stop'), onClick: () => void setStatus('archived') },
              ]}
            />
          )}
        </div>
        <StatusLine row={row} />
        {needs && <GoalCards cards={row.cards} answer={answer} />}
        <p class="text-xs text-fg-muted">{metaOf(row, true)}</p>
        {goal.stepLimit !== undefined && (
          <p class="text-xs text-fg-muted">
            {t('goals.stepsRemaining', {
              remaining: Math.max(0, goal.stepLimit - state.steps.length),
              limit: goal.stepLimit,
            })}
          </p>
        )}
        {!!state.summary?.reading?.from.length && (
          <StepReports
            key={state.summary.reading.roundId}
            roundId={state.summary.reading.roundId}
            row={row}
            onOpenTodo={onOpenTodo}
          />
        )}
        {error && (
          <p role="alert" class="text-xs text-danger">
            {error}
          </p>
        )}
      </div>
      {open.length > 0 && (
        <section aria-label={t('goals.now')} class="space-y-2">
          <h4 class={sectionHead}>{t('goals.now')}</h4>
          {open.map((step) => (
            <div key={step.id} class={`${neoCardClass} px-3 py-2.5 text-xs`}>
              <p class="font-semibold text-fg">
                <GoalDot dot={step.working ? 'working' : 'idle'} />
                {step.title}
              </p>
              {step.note && <p class="mt-0.5 break-words text-fg-muted">{step.note}</p>}
              {step.sinkRef && onOpenTodo && (
                <button
                  type="button"
                  aria-label={`${t('goals.openTodo')} — ${step.title}`}
                  class="mt-1 text-accent hover:underline"
                  onClick={() => onOpenTodo(step.sinkRef!)}
                >
                  {t('goals.openTodo')} ›
                </button>
              )}
            </div>
          ))}
        </section>
      )}
      {(goal.description || goal.doneTest || Object.keys(goal.metrics).length > 0) && (
        <section aria-label={t('goals.aim')} class="space-y-1.5 text-xs">
          <h4 class={sectionHead}>{t('goals.aim')}</h4>
          {goal.description && <p class="whitespace-pre-wrap break-words">{goal.description}</p>}
          {goal.doneTest && (
            <p>
              <span class="font-semibold">{t('goals.doneWhen')}: </span>
              {goal.doneTest}
            </p>
          )}
          {Object.keys(goal.metrics).length > 0 && (
            <div
              role="progressbar"
              aria-label={goal.title}
              aria-valuenow={goal.progress}
              aria-valuemin={0}
              aria-valuemax={100}
              class="h-1.5 overflow-hidden rounded-full bg-fg-faint/20"
            >
              <div style={{ width: `${goal.progress}%` }} class="h-full bg-accent" />
            </div>
          )}
        </section>
      )}
      {goal.summary && (
        <section aria-label={t('goals.summary')} class="space-y-1 text-xs">
          <h4 class={sectionHead}>{t('goals.summary')}</h4>
          <NeoClampedText text={goal.summary} lines={3}>
            <p class="whitespace-pre-wrap break-words">{goal.summary}</p>
          </NeoClampedText>
        </section>
      )}
      <History key={goal.id} state={state} />
    </div>
  );
}

function GoalList({
  initialGoalId,
  sessionId,
  answer,
  onOpenTodo,
}: {
  initialGoalId?: string;
  sessionId: string;
  answer: Answer;
  onOpenTodo?: Open;
}) {
  const [rows, setRows] = useState<GoalRow[]>([]);
  const returnId = useRef<string | null>(null);
  const [selected, setSelected] = useState<string | null>(initialGoalId ?? null);
  const linkedId = selected === initialGoalId ? initialGoalId : undefined;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const shown = useRef(rows);
  const show = (next: GoalRow[]) => {
    shown.current = keepUnchanged(shown.current, next);
    setRows(shown.current);
  };
  useActivityRefresh({
    kind: 'goal',
    fallbackMs: 30_000,
    scope: `${sessionId}:${version}`,
    read: async () => {
      setError('');
      try {
        return { source: shown.current, next: await readRows(sessionId, linkedId) };
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : t('goals.failed'));
        setLoading(false);
        throw cause;
      }
    },
    apply: ({ source, next }) => {
      const cardsChanged = source !== shown.current;
      show(next);
      setLoading(false);
      if (cardsChanged) refreshCards();
    },
  });
  const refreshCards = useActivityRefresh({
    kind: 'neo.changed',
    scope: sessionId,
    read: async () => {
      const source = shown.current;
      return { source, next: await readShownCards(source) };
    },
    apply: ({ source, next }) => {
      if (source !== shown.current) return refreshCards();
      if (source.some((row, index) => row !== next[index])) show(next);
    },
  });
  const page = selected ? rows.find((row) => row.goal.id === selected) : null;
  const latest = useRef(answer);
  latest.current = answer;
  const answers = !!answer.onAnswer;
  const replies = !!answer.onReply;
  const answered = useMemo<Answer>(
    () => ({
      disabled: answer.disabled,
      onAnswer: answers
        ? async (questionId, value) => {
            await latest.current.onAnswer!(questionId, value);
            setVersion((current) => current + 1);
          }
        : undefined,
      onReply: replies ? (question) => latest.current.onReply!(question) : undefined,
    }),
    [answer.disabled, answers, replies]
  );
  return (
    <section aria-label={t('goals.title')} class="mt-2 text-sm" data-neo-goals={sessionId}>
      {loading && !rows.length && (
        <p role="status" class="py-3 text-fg-muted">
          {t('goals.loading')}
        </p>
      )}
      {error && (
        <p role="alert" class="py-3 text-danger">
          {error}{' '}
          <button
            type="button"
            class="text-accent hover:underline"
            onClick={() => setVersion((value) => value + 1)}
          >
            {t('goals.refresh')}
          </button>
        </p>
      )}
      {selected && !page && !loading && !error && <p role="status">{t('goals.missing')}</p>}
      {page ? (
        <GoalPage
          row={page}
          onBack={() => {
            if (linkedId) {
              show([]);
              setLoading(true);
            }
            returnId.current = page.goal.id;
            setSelected(null);
            setVersion((value) => value + 1);
          }}
          onChanged={() => setVersion((value) => value + 1)}
          answer={answered}
          onOpenTodo={onOpenTodo}
        />
      ) : (
        !(loading && !rows.length) &&
        !error && (
          <GoalGroups
            returnId={returnId.current}
            rows={rows}
            onOpen={setSelected}
            answer={answered}
          />
        )
      )}
    </section>
  );
}

export function NeoGoals({
  initialGoalId,
  sessionId,
  onOpenTodo,
  ...answer
}: {
  initialGoalId?: string;
  sessionId: string | null;
  onOpenTodo?: Open;
} & Answer) {
  return sessionId ? (
    <GoalList
      initialGoalId={initialGoalId}
      key={sessionId}
      sessionId={sessionId}
      answer={answer}
      onOpenTodo={onOpenTodo}
    />
  ) : null;
}
