import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import { NEO_OTHER_TOPIC, NEO_OTHER_TOPIC_KEY } from '@hyperneo/shared/types/neo-ask';
import {
  type NeoHumanQueue as Queue,
  type NeoHumanQueueItem,
  type NeoHumanQueueState,
  neoHumanQueueCounts,
  neoHumanQueueKey as queueKey,
} from '@hyperneo/shared/types/neo-snapshot';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../lib/i18n/index.ts';
import { type CardAnswer, QuestionBox } from './NeoAskTodos.tsx';
import { FORM_CHECKBOX_CLASS } from '../components/ui/FormField.tsx';
import { NeoMoreIcon, neoPlainClass } from './NeoCardParts.tsx';
import type { NeoWorkFocus } from './neo-work-reference.ts';
import { neoTopicLabel } from './topic-label.ts';

export type NeoInboxTab = NeoHumanQueueState | 'all';
type QueueFocus = NeoWorkFocus | { questionId: string; askId?: never; todoId?: never };

const STATES: NeoHumanQueueState[] = ['you', 'working', 'waiting', 'held'];
const TABS: NeoInboxTab[] = [...STATES, 'all'];
const SHOWN_TOPICS = 3;
const chip = 'rounded-full border px-3 py-1 text-sm';
const holds = (item: NeoHumanQueueItem, focus: QueueFocus) =>
  focus.questionId
    ? 'questionId' in item && item.questionId === focus.questionId
    : focus.todoId
      ? 'todoId' in item
        ? item.todoId === focus.todoId
        : item.askId === focus.askId && item.todos.some((todo) => todo.id === focus.todoId)
      : item.askId === focus.askId;

export const neoHumanQueueHolds = (queue: Queue, focus: QueueFocus) =>
  queue.items.some((item) => holds(item, focus));

const tone = (on: boolean) =>
  on ? 'border-accent bg-accent/10 text-fg' : 'border-line text-fg-muted hover:text-fg';

export function NeoHumanQueue({
  queue,
  standaloneQuestions,
  onState,
  entries,
  disabled,
  onAnswer,
  onHold,
  onDiscard,
  onLoadDetails,
  onReply,
  onOpen,
  focus,
  reveal = 0,
  onStale,
  onDesktopControl,
  renderAsk,
}: {
  queue: Queue;
  standaloneQuestions?: readonly NeoQuestionEntry[];
  onState?: (state: NeoInboxTab) => void;
  entries: readonly NeoAskEntry[];
  disabled?: boolean;
  onAnswer: (questionId: string, answer: CardAnswer) => Promise<void> | void;
  onHold: (questionId: string, held: boolean) => void;
  onDiscard?: (questionId: string) => void;
  onLoadDetails?: (askId: string) => Promise<NeoAskEntry>;
  onReply?: (question: NeoQuestionEntry) => void;
  onOpen?: (link: string, title: string) => void;
  focus?: QueueFocus | null;
  reveal?: number;
  onStale?: () => Promise<unknown>;
  onDesktopControl?: (todoId: string, on: boolean) => void;
  renderAsk?: (entry: NeoAskEntry, refreshing?: boolean) => ComponentChildren;
}) {
  const [state, setState] = useState<NeoInboxTab>('you');
  useEffect(() => onState?.(state), [state]);
  useEffect(() => () => onState?.('you'), []);
  const [topic, setTopic] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, NeoAskEntry>>({});
  const title = (id: string) => {
    const item = queue.items.find((candidate) => queueKey(candidate) === id);
    return (
      entries.find((entry) => entry.ask.id === id)?.ask.title ??
      details[id]?.ask.title ??
      (item && ('questionId' in item ? item.text : item.title)) ??
      id
    );
  };
  const topicKey = (id: string) =>
    queue.topics?.[id]?.topicKey ?? (queue.topics ? NEO_OTHER_TOPIC_KEY : id);
  const topics = new Map<string, { label: string; counts: Queue['counts'][string] }>();
  for (const [id, counts] of Object.entries(neoHumanQueueCounts(queue))) {
    const key = topicKey(id);
    const existing = topics.get(key);
    if (existing) {
      for (const s of STATES) existing.counts[s] += counts[s];
    } else {
      const label = queue.topics
        ? neoTopicLabel(queue.topics[id] ?? { topic: NEO_OTHER_TOPIC, topicKey: key })!
        : title(id);
      topics.set(key, { label, counts: { ...counts } });
    }
  }
  const [attempt, setAttempt] = useState(0);
  const shown = useRef<Record<string, NeoAskEntry>>({});
  const [settled, setSettled] = useState(0);
  const requests = useRef(
    new Map<string, { pending: boolean; queue: Queue; known: string; attempt: number }>()
  );
  const known = entries.map((entry) => `${entry.ask.id}:${entry.ask.updatedAt}`).join();
  const current = (request: { queue: Queue; known: string; attempt: number }) =>
    request.queue === queue && request.known === known && request.attempt === attempt;
  const covers = (loaded: NeoAskEntry, askId: string) =>
    queue.items.every(
      (item) =>
        item.askId !== askId ||
        !('questionId' in item) ||
        loaded.questions.some((question) => question.id === item.questionId)
    );
  const card = (askId: string): NeoAskEntry | undefined => {
    const entry = entries.find((candidate) => candidate.ask.id === askId);
    if (entry && !entry.summary) return entry;
    const loaded = details[askId];
    if (!loaded || !covers(loaded, askId)) return undefined;
    return !entry || loaded.ask.updatedAt >= entry.ask.updatedAt ? loaded : undefined;
  };
  const failed = (askId: string) => {
    const request = requests.current.get(askId);
    return !!request && !request.pending && current(request) && !card(askId);
  };
  const focused = focus && queue.items.find((item) => holds(item, focus));
  const focusReady = !!focused?.askId && !!card(focused.askId);
  const outside = focus && !focused ? focus.askId : null;
  useEffect(() => {
    if (topic !== null && !topics.has(topic)) setTopic(null);
  }, [queue, topic]);
  const revealed = useRef<{ reveal: number; done: boolean } | null>(null);
  useEffect(() => {
    if (!focus || revealed.current?.reveal === reveal) return;
    if (!queue.topics || !focused || topic !== topicKey(queueKey(focused))) setTopic(null);
    if (!focused) return;
    revealed.current = { reveal, done: false };
    setState(focused.step ?? 'all');
  }, [reveal, focus, focused]);
  useEffect(() => {
    const request = revealed.current;
    if (!focus || !focused || !request || request.reveal !== reveal || request.done) return;
    if (
      (focused.step ?? 'all') !== state ||
      (topic !== null && topicKey(queueKey(focused)) !== topic)
    )
      return;
    let restore = () => {};
    const frame = requestAnimationFrame(() => {
      const target = [
        focus.questionId && `neo-ref-question-${focus.questionId}`,
        focus.todoId && `neo-ref-todo-${focus.todoId}`,
        focus.askId && `neo-ref-ask-${focus.askId}`,
      ]
        .map((id) => id && document.getElementById(id))
        .find((node): node is HTMLElement => !!node);
      if (!target) return;
      const prior = target.getAttribute('tabindex');
      target.tabIndex = -1;
      target.classList.add('ring-2', 'ring-accent');
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'center' });
      if (focusReady || !focused.askId || failed(focused.askId)) request.done = true;
      restore = () => {
        target.classList.remove('ring-2', 'ring-accent');
        if (prior === null) target.removeAttribute('tabindex');
        else target.setAttribute('tabindex', prior);
      };
    });
    return () => {
      cancelAnimationFrame(frame);
      restore();
    };
  }, [focus, focused && focused.step, state, topic, focusReady, reveal]);
  const count = (s: NeoInboxTab, key: string | null) =>
    s === 'all'
      ? queue.items.length
      : key === null
        ? [...topics.values()].reduce((total, { counts }) => total + counts[s], 0)
        : (topics.get(key)?.counts[s] ?? 0);
  const choices = [...topics].filter(([key]) => key === topic || count(state, key) > 0);
  const overflow = choices.slice(SHOWN_TOPICS);
  const selectedOverflow = overflow.some(([key]) => key === topic) ? (topic ?? '') : '';
  const items = queue.items.filter((item) =>
    state === 'all'
      ? item.askId === undefined
      : item.step === state && (topic === null || topicKey(queueKey(item)) === topic)
  );
  const groups = [...new Set(items.flatMap(({ askId }) => (askId ? [askId] : [])))];
  const runs: { id: string; first: boolean; items: NeoHumanQueueItem[] }[] = [];
  for (const item of items) {
    const id = queueKey(item);
    const last = runs.at(-1);
    if (last?.id === id) last.items.push(item);
    else runs.push({ id, first: !runs.some((run) => run.id === id), items: [item] });
  }
  const inState = (entry: NeoAskEntry): NeoAskEntry => {
    const own = items.filter((item) => item.askId === entry.ask.id);
    return {
      ...entry,
      questions: entry.questions.filter((question) =>
        own.some((item) => 'questionId' in item && item.questionId === question.id)
      ),
      todos: entry.todos
        .filter((todo) =>
          own.some((item) =>
            'todoId' in item ? item.todoId === todo.id : item.todos.some(({ id }) => id === todo.id)
          )
        )
        .map((todo) => {
          const item = own.find(
            (candidate) => 'todoId' in candidate && candidate.todoId === todo.id
          );
          const queued = item && 'todoId' in item ? item : undefined;
          const waitingOn = queued?.waitingOn;
          const ownLine = waitingOn === 'condition' || (waitingOn === 'pack' && !!queued?.reason);
          return waitingOn && !ownLine
            ? { ...todo, statusCodes: [{ code: `queue.waitingOn.${waitingOn}`, params: {} }] }
            : todo;
        }),
    };
  };
  const stale = groups.filter((id) => !card(id));
  const arrived = useRef<{
    frame: number;
    done: (() => void)[];
    loaded: Record<string, NeoAskEntry>;
  }>({ frame: 0, done: [], loaded: {} });
  useEffect(() => () => cancelAnimationFrame(arrived.current.frame), []);
  const settle = (done: () => void, id?: string, value?: NeoAskEntry) => {
    const batch = arrived.current;
    batch.done.push(done);
    if (id && value) batch.loaded[id] = value;
    if (batch.frame) return;
    batch.frame = requestAnimationFrame(() => {
      const { done: finished, loaded } = arrived.current;
      arrived.current = { frame: 0, done: [], loaded: {} };
      for (const finish of finished) finish();
      setDetails((known) => ({ ...known, ...loaded }));
      setSettled((value) => value + 1);
    });
  };
  useEffect(() => {
    if (!onLoadDetails) return;
    for (const id of stale) {
      const previous = requests.current.get(id);
      if (previous && (previous.pending || current(previous))) continue;
      const request = { pending: true, queue, known, attempt };
      requests.current.set(id, request);
      const done = () => {
        request.pending = false;
      };
      void onLoadDetails(id).then(
        (value) => settle(done, id, value),
        () => settle(done)
      );
    }
  }, [stale.join(), onLoadDetails, known, queue, attempt, settled]);
  const closed = queue.items.some(
    (item) =>
      'questionId' in item &&
      item.askId &&
      !!card(item.askId)?.questions.some(
        (question) => question.id === item.questionId && question.state !== 'open'
      )
  );
  const staleQueue = useRef<Queue | null>(null);
  const [staleFailed, setStaleFailed] = useState(false);
  useEffect(() => {
    if (!closed || !onStale || staleFailed || staleQueue.current === queue) return;
    staleQueue.current = queue;
    Promise.resolve()
      .then(onStale)
      .catch(() => setStaleFailed(true));
  }, [closed, queue, onStale, staleFailed]);
  const anchored = new Set<string>();
  const anchor = (todoId: string, askId?: string) => {
    const elsewhere = entries.some(
      (entry) => entry.ask.id !== askId && entry.todos.some((todo) => todo.id === todoId)
    );
    if ((askId && elsewhere) || anchored.has(todoId)) return undefined;
    anchored.add(todoId);
    return `neo-ref-todo-${todoId}`;
  };
  if (!queue.items.length) return null;
  return (
    <div data-human-queue class="mt-3 space-y-3">
      {staleFailed && (
        <p role="alert" class="text-sm text-danger">
          {t('queue.refreshFailed')}{' '}
          <button
            type="button"
            class={neoPlainClass}
            onClick={() => {
              staleQueue.current = null;
              setStaleFailed(false);
            }}
          >
            {t('chat.retry')}
          </button>
        </p>
      )}
      <div role="group" aria-label={t('queue.state')} class="flex flex-wrap gap-2">
        {TABS.map((s) => (
          <button
            key={s}
            type="button"
            data-queue-state={s}
            class={`${chip} ${tone(state === s)}`}
            aria-pressed={state === s}
            onClick={() => setState(s)}
          >
            {t(`queue.state.${s}`)} {count(s, topic)}
          </button>
        ))}
      </div>
      {state !== 'all' && (
        <div
          role="group"
          aria-label={t(queue.topics ? 'queue.topic' : 'queue.ask')}
          class="flex items-center gap-2"
        >
          <div class="scrollbar-none flex min-w-0 flex-1 gap-2 overflow-x-auto">
            <button
              type="button"
              class={`${chip} ${tone(topic === null)} shrink-0 whitespace-nowrap`}
              aria-pressed={topic === null}
              onClick={() => setTopic(null)}
            >
              {t('queue.allAsks')} {count(state, null)}
            </button>
            {choices.slice(0, SHOWN_TOPICS).map(([key, { label }]) => (
              <button
                key={key}
                type="button"
                class={`${chip} ${tone(topic === key)} max-w-[12rem] shrink-0 truncate`}
                aria-pressed={topic === key}
                onClick={() => setTopic(key)}
              >
                {label} {count(state, key)}
              </button>
            ))}
          </div>
          {overflow.length > 0 && (
            <span
              class={`${tone(!!selectedOverflow)} relative grid size-8 shrink-0 place-items-center rounded-full border focus-within:ring-2 focus-within:ring-inset focus-within:ring-accent`}
            >
              <NeoMoreIcon />
              <select
                aria-label={t('queue.more')}
                title={t('queue.more')}
                class="absolute inset-0 size-full cursor-pointer opacity-0"
                value={selectedOverflow}
                onChange={(event) => setTopic(event.currentTarget.value || null)}
              >
                <option value="">{t('queue.more')}</option>
                {overflow.map(([key, { label }]) => (
                  <option key={key} value={key}>
                    {label} {count(state, key)}
                  </option>
                ))}
              </select>
            </span>
          )}
        </div>
      )}
      {runs.map(({ id, first, items: run }) => {
        if (run[0].askId === undefined) {
          const question = standaloneQuestions?.find((candidate) => candidate.id === id);
          return (
            question && (
              <QuestionBox
                key={id}
                question={question}
                disabled={disabled}
                onAnswer={(answer) => onAnswer(id, answer)}
                onDiscard={onDiscard && (() => onDiscard(id))}
                hold={{ held: !!question.heldAt, toggle: () => onHold(id, !question.heldAt) }}
                onOpen={onOpen}
                onReply={onReply && (() => onReply(question))}
              />
            )
          );
        }
        const validated = renderAsk && id !== outside ? card(id) : undefined;
        if (validated) shown.current[id] = validated;
        const full = renderAsk && id !== outside && (validated ?? shown.current[id]);
        const showFull = !!full;
        if (showFull && !first) return null;
        return (
          <section
            key={first ? id : `${id}:${'questionId' in run[0] ? run[0].questionId : run[0].todoId}`}
            id={id === outside || showFull || !first ? undefined : `neo-ref-ask-${id}`}
            data-queue-ask={id}
            aria-label={title(id)}
            class={showFull ? undefined : 'rounded-2xl border border-line p-4'}
          >
            {!showFull && <h3 class="text-sm font-medium">{title(id)}</h3>}
            {showFull && !validated && !failed(id) && (
              <p role="status" class="mt-2 text-sm text-fg-muted">
                {t('queue.refreshing')}
              </p>
            )}
            {showFull && failed(id) && (
              <p role="alert" class="mt-2 text-sm text-danger">
                {t('queue.loadFailed')}{' '}
                <button
                  type="button"
                  class={neoPlainClass}
                  onClick={() => setAttempt((value) => value + 1)}
                >
                  {t('chat.retry')}
                </button>
              </p>
            )}
            {showFull
              ? renderAsk(inState(full), !validated)
              : run.map((item) => (
                  <QueueItem
                    key={'questionId' in item ? item.questionId : item.todoId}
                    item={item}
                    entry={card(id) ?? details[id]}
                    listed={entries.find((candidate) => candidate.ask.id === id)}
                    refreshing={!card(id)}
                    onDesktopControl={onDesktopControl}
                    failed={failed(id)}
                    onRetry={() => setAttempt((value) => value + 1)}
                    anchor={anchor}
                    disabled={disabled}
                    onAnswer={onAnswer}
                    onHold={onHold}
                    onDiscard={onDiscard}
                    onReply={onReply}
                    onOpen={onOpen}
                  />
                ))}
          </section>
        );
      })}
    </div>
  );
}

function QueueItem({
  item,
  entry,
  listed,
  failed,
  refreshing,
  onRetry,
  anchor,
  disabled,
  onAnswer,
  onHold,
  onDiscard,
  onReply,
  onOpen,
  onDesktopControl,
}: {
  item: NeoHumanQueueItem;
  entry?: NeoAskEntry;
  listed?: NeoAskEntry;
  failed?: boolean;
  refreshing?: boolean;
  onDesktopControl?: (todoId: string, on: boolean) => void;
  onRetry: () => void;
  anchor: (todoId: string, askId?: string) => string | undefined;
  disabled?: boolean;
  onAnswer: (questionId: string, answer: CardAnswer) => Promise<void> | void;
  onHold: (questionId: string, held: boolean) => void;
  onDiscard?: (questionId: string) => void;
  onReply?: (question: NeoQuestionEntry) => void;
  onOpen?: (link: string, title: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if ('todoId' in item) {
    const todo = [...(entry?.todos ?? []), ...(listed?.todos ?? [])].find(
      (candidate) => candidate.id === item.todoId
    );
    const desktop =
      onDesktopControl &&
      todo &&
      todo.desktopApps?.length &&
      !todo.worker?.daemon &&
      ['todo', 'doing', 'blocked'].includes(todo.state)
        ? todo
        : undefined;
    return (
      <div id={anchor(item.todoId)} data-ask-todo={item.todoId} class="mt-2 text-sm">
        <p class="flex flex-wrap justify-between gap-2">
          {desktop ? (
            <button
              type="button"
              class="text-left hover:underline"
              aria-expanded={open}
              aria-label={t(open ? 'todo.hideDetails' : 'todo.showDetails', { title: item.title })}
              onClick={() => setOpen(!open)}
            >
              {item.title}
            </button>
          ) : (
            <span>{item.title}</span>
          )}
          {item.waitingOn && (
            <span class="text-fg-muted">{t(`queue.waitingOn.${item.waitingOn}`)}</span>
          )}
        </p>
        {item.reason && <p class="mt-0.5 text-xs text-fg-muted">{item.reason}</p>}
        {desktop && open && (
          <label class="mt-1 flex w-fit items-center gap-2 text-xs text-fg-muted">
            <input
              type="checkbox"
              class={`${FORM_CHECKBOX_CLASS} accent-accent`}
              disabled={disabled || refreshing}
              checked={desktop.named?.desktopControl !== false}
              onChange={(event) =>
                onDesktopControl?.(item.todoId, (event.target as HTMLInputElement).checked)
              }
            />
            {t('todo.desktopControl')}
          </label>
        )}
        {failed && (
          <p role="alert" class="mt-1 text-xs text-danger">
            {t('queue.stepFailed')}{' '}
            <button type="button" class={neoPlainClass} onClick={onRetry}>
              {t('chat.retry')}
            </button>
          </p>
        )}
      </div>
    );
  }
  const held = item.step === 'held';
  const hold = { held, toggle: () => onHold(item.questionId, !held) };
  const known = entry?.questions.find((card) => card.id === item.questionId);
  const question = known?.state === 'open' ? known : undefined;
  return (
    <div data-queue-card={item.questionId}>
      <p class="mt-2 flex flex-wrap gap-x-2 text-xs text-fg-muted">
        {item.todos.length ? (
          item.todos.map((todo) => (
            <span key={todo.id} id={anchor(todo.id, item.askId)}>
              {todo.title}
            </span>
          ))
        ) : (
          <span>{t('queue.wholeAsk')}</span>
        )}
      </p>
      {question ? (
        <QuestionBox
          question={question}
          disabled={disabled || refreshing}
          onAnswer={(answer) => onAnswer(item.questionId, answer)}
          onDiscard={onDiscard && (() => onDiscard(item.questionId))}
          onReply={onReply && (() => onReply(question))}
          onOpen={onOpen}
          hold={hold}
        />
      ) : (
        <div
          id={`neo-ref-question-${item.questionId}`}
          class="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm"
        >
          <span>{item.text}</span>
          {failed && (
            <span role="alert" class="text-danger">
              {t('queue.loadFailed')}{' '}
              <button type="button" class={neoPlainClass} onClick={onRetry}>
                {t('chat.retry')}
              </button>
            </span>
          )}
          {!known && (
            <button type="button" class={neoPlainClass} disabled={disabled} onClick={hold.toggle}>
              {t(held ? 'queue.takeBack' : 'queue.hold')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
