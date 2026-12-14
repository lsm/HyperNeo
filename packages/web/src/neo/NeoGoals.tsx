import type { NeoQuestionAnswer, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import type { OperationName } from '@hyperneo/shared/types/operation-names';
import { type MatterEntry, fromMatterOwner } from './matter-client.ts';
import { memo } from 'preact/compat';
import { useMemo, useRef, useState } from 'preact/hooks';
import { Dropdown } from '../components/ui/Dropdown.tsx';
import { useActivityRefresh } from '../hooks/useActivityRefresh.ts';
import { connectionManager } from '../lib/connection-manager.ts';
import { invokeOperation, requireAccepted, type OperationRejection } from '../lib/operations.ts';
import { locale, t } from '../lib/i18n/index.ts';
import { NeoClampedText } from './NeoClampedText.tsx';
import { QuestionBox } from './NeoAskTodos.tsx';
import { neoCardClass, NeoMoreIcon, neoPlainClass } from './NeoCardParts.tsx';
import { neoNow, neoRelativeTime } from './neo-time.ts';
import { NeoWorkEmpty } from './NeoWorkEmpty.tsx';

type GoalPlace = 'human' | 'thinking' | 'think' | 'wait';
type GoalQuestion = {
  id: string;
  text: string;
  askedAt: number;
  answeredAt: number | null;
  answer: string | null;
  cardId: string | null;
};
type GoalRound = {
  id: string;
  number: number;
  startedAt: number;
  outcome: string | null;
  note: string;
};
type GoalStep = {
  id: string;
  roundId: string | null;
  sinkRef: string | null;
  title: string;
  status: 'open' | 'settled';
  working: boolean;
  note: string;
  outcome: 'done' | 'failed' | 'dropped' | null;
  handoff: string | null;
};
type GoalState = {
  place: GoalPlace | null;
  questions: GoalQuestion[];
  rounds: GoalRound[];
  steps: GoalStep[];
};
type GoalRow = { goal: SessionGoal; state: GoalState; cards: NeoQuestionEntry[] };
type Group = 'needs' | 'progress' | 'paused' | 'finished';
type Open = (id: string) => void;
type Answer = {
  disabled?: boolean;
  onAnswer?: (questionId: string, answer: NeoQuestionAnswer) => Promise<void> | void;
  onReply?: (question: NeoQuestionEntry) => void;
};
type Dot = 'deciding' | 'working' | 'idle';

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
  const card = result.entry.questions.find((card) => card.id === id && card.state === 'open');
  return card ? fromMatterOwner(card) : null;
}

const openQuestions = (state: GoalState) => state.questions.filter((q) => q.answeredAt === null);

async function readCards(state: GoalState) {
  const cards = await Promise.all(openQuestions(state).map(readCard));
  return cards.filter((card) => card !== null);
}

async function readRows(sessionId: string): Promise<GoalRow[]> {
  const { goals } = await read<{ goals: SessionGoal[] }>('goal.session.list', {
    ownerSessionId: sessionId,
    includeClosed: true,
  });
  return Promise.all(
    goals.map(async (goal) => {
      const state = await read<GoalState>('goal.state.get', { goalId: goal.id });
      return { goal, state, cards: await readCards(state) };
    })
  );
}

async function readShownCards(rows: GoalRow[]) {
  return new Map(
    await Promise.all(rows.map(async (row) => [row.goal.id, await readCards(row.state)] as const))
  );
}

const withCards = (rows: GoalRow[], cards: ReadonlyMap<string, NeoQuestionEntry[]>) =>
  rows.map((row) => ({ ...row, cards: cards.get(row.goal.id) ?? row.cards }));
function keepUnchanged(current: GoalRow[], next: GoalRow[]) {
  const before = new Map(current.map((row) => [row.goal.id, row]));
  return next.map((row) => {
    const was = before.get(row.goal.id);
    return was && JSON.stringify(was) === JSON.stringify(row) ? was : row;
  });
}
const openSteps = (state: GoalState) => state.steps.filter((step) => step.status === 'open');

function groupOf({ goal, state }: GoalRow): Group {
  if (goal.status === 'completed' || goal.status === 'archived') return 'finished';
  if (goal.status === 'paused') return 'paused';
  return state.place === 'human' || openQuestions(state).length ? 'needs' : 'progress';
}

const lastRoundAt = ({ goal, state }: GoalRow) => state.rounds[0]?.startedAt ?? goal.updatedAt;
const order: Record<Group, (a: GoalRow, b: GoalRow) => number> = {
  needs: (a, b) =>
    (openQuestions(a.state)[0]?.askedAt ?? 0) - (openQuestions(b.state)[0]?.askedAt ?? 0),
  progress: (a, b) => lastRoundAt(b) - lastRoundAt(a),
  paused: (a, b) => lastRoundAt(b) - lastRoundAt(a),
  finished: (a, b) =>
    (b.goal.completedAt ?? b.goal.updatedAt) - (a.goal.completedAt ?? a.goal.updatedAt),
};

function statusOf({ goal, state }: GoalRow): { text: string; label?: boolean; dot?: Dot } {
  if (goal.status === 'completed') return { text: t('goals.status.completed') };
  if (goal.status === 'archived') return { text: t('goals.status.stopped') };
  if (goal.status === 'paused') return { text: t('goals.status.paused') };
  if (!goal.planner) return { text: t('goals.status.legacy') };
  if (state.place === 'human' || openQuestions(state).length)
    return { text: t('goals.status.needsAnswer'), label: true };
  const open = openSteps(state);
  if (state.place !== 'wait' || !open[0])
    return { text: t('goals.status.deciding'), dot: 'deciding' };
  const working = open.filter((step) => step.working);
  if (working.length)
    return {
      text: `${t(working.length === 1 ? 'goals.status.running1' : 'goals.status.running', { n: working.length })} · ${open[0].title}`,
      dot: 'working',
    };
  return {
    text: `${t('goals.status.waitingOn')} ${open[0].title}${open[0].note ? `: ${open[0].note}` : ''}`,
    dot: 'idle',
  };
}

function when(at: number) {
  return neoRelativeTime(at, neoNow.value, locale.value)?.label ?? '';
}

function metaOf(row: GoalRow, page = false): string {
  const { goal, state } = row;
  const needs = groupOf(row) === 'needs';
  const last = state.rounds[0];
  const round = last
    ? needs
      ? t('goals.round', { n: last.number })
      : `${t('goals.round', { n: last.number })} · ${when(last.startedAt)}`
    : goal.status === 'active' && goal.planner
      ? t('goals.startingRound')
      : '';
  const progress = Object.keys(goal.metrics).length ? `${goal.progress}%` : '';
  const more = openQuestions(state).length - 1;
  const extra = needs && !page && more > 0 ? t('goals.status.more', { n: more }) : '';
  return [round, progress, extra].filter(Boolean).join(' · ');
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
  return (
    <p class="break-words text-xs text-fg">
      <GoalDot dot={status.dot} />
      {status.label ? <span class="font-semibold text-accent">{status.text}</span> : status.text}
    </p>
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
          onAnswer={(value) => void answer.onAnswer?.(question.id, value)}
          onReply={answer.onReply && (() => answer.onReply!(question))}
        />
      ))}
    </div>
  );
}

const GoalListRow = memo(function GoalListRow({
  row,
  onOpen,
  answer,
}: {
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
  rows,
  onOpen,
  answer,
}: {
  rows: GoalRow[];
  onOpen: (id: string) => void;
  answer: Answer;
}) {
  const [finishedOpen, setFinishedOpen] = useState(false);
  const by = (group: Group) => rows.filter((row) => groupOf(row) === group).sort(order[group]);
  const finished = by('finished');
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
            {by(group).map((row) => (
              <GoalListRow key={row.goal.id} row={row} onOpen={onOpen} answer={answer} />
            ))}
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
          {finishedOpen &&
            finished.map((row) => (
              <GoalListRow key={row.goal.id} row={row} onOpen={onOpen} answer={answer} />
            ))}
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
          <h3 class="break-words text-base font-semibold text-fg">{goal.title}</h3>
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
        {error && (
          <p role="alert" class="text-xs text-danger">
            {error}
          </p>
        )}
      </div>
      {!(needs && !open.length) && (
        <section aria-label={t('goals.now')} class="space-y-2">
          <h4 class={sectionHead}>{t('goals.now')}</h4>
          {open.length ? (
            open.map((step) => (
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
            ))
          ) : (
            <p class="text-xs text-fg-soft">{t('goals.status.deciding')}</p>
          )}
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
  sessionId,
  answer,
  onOpenTodo,
}: {
  sessionId: string;
  answer: Answer;
  onOpenTodo?: Open;
}) {
  const [rows, setRows] = useState<GoalRow[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const shown = useRef(rows);
  shown.current = rows;
  useActivityRefresh({
    kind: 'goal',
    fallbackMs: 30_000,
    scope: `${sessionId}:${version}`,
    read: async () => {
      setError('');
      try {
        return await readRows(sessionId);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : t('goals.failed'));
        setLoading(false);
        throw cause;
      }
    },
    apply: (next) => {
      setRows((current) => keepUnchanged(current, next));
      setLoading(false);
    },
  });
  useActivityRefresh({
    kind: 'neo.changed',
    scope: sessionId,
    read: () => readShownCards(shown.current),
    apply: (cards) => setRows((current) => keepUnchanged(current, withCards(current, cards))),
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
      {page ? (
        <GoalPage
          row={page}
          onBack={() => {
            setSelected(null);
            setVersion((value) => value + 1);
          }}
          onChanged={() => setVersion((value) => value + 1)}
          answer={answered}
          onOpenTodo={onOpenTodo}
        />
      ) : (
        !(loading && !rows.length) &&
        !error && <GoalGroups rows={rows} onOpen={setSelected} answer={answered} />
      )}
    </section>
  );
}

export function NeoGoals({
  sessionId,
  onOpenTodo,
  ...answer
}: {
  sessionId: string | null;
  onOpenTodo?: Open;
} & Answer) {
  return sessionId ? (
    <GoalList key={sessionId} sessionId={sessionId} answer={answer} onOpenTodo={onOpenTodo} />
  ) : null;
}
