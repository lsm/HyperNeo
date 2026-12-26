import {
  previewLinkedReferenceCandidates,
  previewLinkedReferenceSpans,
} from '@hyperneo/shared/types/artifact-reference';
import type {
  NeoAskEntry,
  NeoQuestionAnswer,
  NeoQuestionEntry,
  NeoTodoEntry,
  NeoTodoPriority,
} from '@hyperneo/shared/types/neo-ask';
import { withBrowserHelpers } from '@hyperneo/shared/types/neo-desktop-apps';
import { workerEngine } from '@hyperneo/shared/types/worker-identity';
import { useSignal } from '@preact/signals';
import { memo } from 'preact/compat';
import { createContext } from 'preact';
import { useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ArtifactCards } from '../components/artifacts/ArtifactCards.tsx';
import { FileReferenceCards } from '../components/artifacts/FileReferenceCards.tsx';
import MarkdownRenderer from '../components/chat/MarkdownRenderer.tsx';
import { ConfirmModal } from '../components/ui/ConfirmModal.tsx';
import { Dropdown } from '../components/ui/Dropdown.tsx';
import { IconButton } from '../components/ui/IconButton.tsx';
import { Modal } from '../components/ui/Modal.tsx';
import { useFileLinks } from '../lib/use-file-links.ts';
import { locale, type MessageKey, t } from '../lib/i18n/index.ts';
import { confirmCombinedAction } from '../lib/runtime-capabilities.ts';
import { systemState } from '../lib/state.ts';
import { toast } from '../lib/toast.ts';
import { copyToClipboard } from '../lib/utils.ts';
import {
  NeoMoreIcon,
  NeoSessionMark,
  NeoSessionOpen,
  neoCardClass,
  neoFooterClass,
  neoPlainClass,
  neoPrimaryClass,
  neoSecondaryClass,
} from './NeoCardParts.tsx';
import { NeoTime } from './NeoTime.tsx';
import { type NeoDoneTodosPage, neoDonePageMerge } from './neo-asks.ts';
import { neoNow, neoRelativeTime } from './neo-time.ts';
import {
  NEO_TODO_PRIORITIES,
  type NeoTodoControl,
  neoTodoControllable,
  neoTodoHoldable,
  neoTodoResumable,
} from './todo-controls.ts';
import {
  neoQuestionOption,
  neoDisplayed,
  neoQuestionText,
  neoTodoDetail,
  neoTodoHasMore,
  neoTodoNextAction,
  neoTodoStatus,
} from './todo-status.ts';
import { neoTopicColor } from './topic-color.ts';
import { neoTopicLabel } from './topic-label.ts';
import { neoSessionKind, noteOtherMachine } from './work-driver.ts';
import { type WorkerActivity, workerActivityLabel } from './worker-activity.ts';
import { NeoPublicationSession } from './NeoPublicationSession.tsx';
import { archiveChat } from './archive-chat.ts';

const states = {
  waiting: ['ask.state.waiting', 'text-warning neo-waiting', 'font-semibold'],
  doing: ['ask.state.doing', 'text-[var(--neo-teal)]', ''],
  done: ['ask.state.done', 'text-success', ''],
  dropped: ['ask.state.dropped', 'text-fg-faint', ''],
  todo: ['ask.state.todo', 'text-fg-faint', ''],
} as const;

const WORKING_LABELS = new Set(['queue.waitingOn.neo', 'queue.waitingOn.daemon']);

const marks = {
  todo: ['○', 'text-fg-faint'],
  doing: ['●', 'text-accent'],
  blocked: ['!', 'text-warning'],
  done: ['✓', 'text-success'],
  removed: ['', 'text-fg-faint'],
} as const;

const choiceClass =
  'flex min-w-0 max-w-full items-center gap-2.5 rounded-[11px] border-[1.5px] border-accent/60 bg-surface px-2.5 py-[9px] text-left text-sm text-fg [overflow-wrap:anywhere] hover:border-accent focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50';

const outlineClass =
  'inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-line-strong bg-control-fill px-2.5 py-1.5 text-xs font-semibold text-fg hover:border-accent/40 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50';

function ChoiceOptionText({
  question,
  option,
  index,
}: {
  question: NeoQuestionEntry;
  option: string;
  index: number;
}) {
  const detail = question.optionDetails?.[option];
  return (
    <>
      {!question.action && (
        <span
          data-choice-number
          aria-hidden="true"
          class={
            question.multiple
              ? 'shrink-0 tabular-nums font-semibold text-fg-muted'
              : 'flex size-6 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-bold tabular-nums text-accent-fg'
          }
        >
          {question.optionLabels?.[index] ?? String(index + 1)}
        </span>
      )}
      <span class="min-w-0">
        {neoQuestionOption(question, option)}
        {question.recommended === option && (
          <span class="neo-recommended ml-1.5 whitespace-nowrap rounded-full bg-accent/15 px-1.5 py-px align-middle text-[11px] font-semibold text-accent">
            {t('question.recommended')}
          </span>
        )}
        {detail && <span class="block font-normal text-fg-muted">{detail}</span>}
      </span>
    </>
  );
}

export function neoQuestionAnswerLabel(
  question: Pick<
    NeoQuestionEntry,
    'answer' | 'kind' | 'yesLabel' | 'noLabel' | 'options' | 'optionCodes'
  > & {
    answeredBy?: NeoQuestionEntry['answeredBy'];
  },
  todos: readonly NeoTodoEntry[]
) {
  const answer = question.answer;
  if (answer === null) return '';
  if (question.kind === 'yesno' && question.answeredBy === 'button')
    return answer === 'yes'
      ? (question.yesLabel ?? t('question.confirm'))
      : (question.noLabel ?? t('question.cancel'));
  return Array.isArray(answer)
    ? answer
        .map(
          (value) =>
            todos.find((todo) => todo.id === value)?.title ?? neoQuestionOption(question, value)
        )
        .join(t('list.separator')) || t('question.none')
    : neoQuestionOption(question, answer);
}

function readExpanded(key: string): string[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function useExpandedTodos(sessionId: string, askId: string) {
  const key = `neo.todoDetails:${JSON.stringify([sessionId, askId])}`;
  const [stored, setStored] = useState(() => ({ key, ids: readExpanded(key) }));
  const expanded = stored.key === key ? stored.ids : readExpanded(key);
  const setExpanded = (ids: string[]) => {
    setStored({ key, ids });
    try {
      sessionStorage.setItem(key, JSON.stringify(ids));
    } catch {}
  };
  return { expanded, setExpanded };
}

function CardFileText({
  text,
  kind,
  id,
  onOpen,
}: {
  text: string;
  kind: 'todo' | 'question';
  id: string;
  onOpen?: () => void;
}) {
  const spans = useMemo(() => previewLinkedReferenceSpans(text), [text]);
  const links = useFileLinks(
    { kind, id },
    spans.map((span) => span.reference)
  );
  let cursor = 0;
  const pieces = spans.flatMap(({ start, end, reference }) => {
    const before = text.slice(cursor, start);
    cursor = end;
    const open = () => links.open(reference, onOpen);
    return [
      before,
      <span
        key={start}
        role="link"
        tabIndex={0}
        class={`pointer-events-auto cursor-pointer ${links.refused.has(reference) ? 'text-fg-muted' : 'text-accent'} underline decoration-dotted underline-offset-2 focus-visible:outline-accent`}
        aria-label={t('artifact.openNamed', { name: reference })}
        onClick={(event) => {
          event.stopPropagation();
          open();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            open();
          }
        }}
      >
        {text.slice(start, end)}
      </span>,
    ];
  });
  return (
    <>
      {pieces}
      {text.slice(cursor)}
    </>
  );
}

const PLAIN_STATUS = new Set(['todo.doing', 'todo.done', 'todo.notStarted']);

function NeoDesktopIcon() {
  return (
    <svg
      class="h-5 w-5"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="12" rx="1.5" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  );
}

const TODO_ROW_PAGE = 50;
function scrollRoot(element: HTMLElement) {
  for (let node = element.parentElement; node; node = node.parentElement)
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  return null;
}

const PRIORITY_LABELS: Record<NeoTodoPriority, MessageKey> = {
  urgent: 'todo.priority.urgent',
  high: 'todo.priority.high',
  normal: 'todo.priority.normal',
  low: 'todo.priority.low',
};

type TodoRowProps = {
  activity?: MessageKey;
  todo: NeoTodoEntry;
  onControl?: (todo: NeoTodoEntry, control: NeoTodoControl) => Promise<void>;
  disabled?: boolean;
  onDesktopControl?: (todoId: string, on: boolean) => void;
  expanded?: boolean;
  anchorPrefix?: string;
  onToggle?: (todoId: string) => void;
  number?: number;
  onOpen?: (link: string, title: string) => void;
};

const sameTodoRow = (prev: TodoRowProps, next: TodoRowProps) =>
  [...new Set([...Object.keys(prev), ...Object.keys(next)])].every((key) =>
    key === 'todo'
      ? prev.todo === next.todo || JSON.stringify(prev.todo) === JSON.stringify(next.todo)
      : prev[key as keyof TodoRowProps] === next[key as keyof TodoRowProps]
  );

const TodoRow = memo(function TodoRow({
  todo: stored,
  number,
  onOpen,
  expanded = false,
  anchorPrefix = '',
  onToggle,
  onControl,
  disabled,
  onDesktopControl,
  activity,
}: TodoRowProps) {
  const todo = useMemo(() => neoDisplayed(stored), [stored]);
  const [mark, color] = todo.statusCodes?.some((code) => code.code === 'todo.held')
    ? (['‖', 'text-warning'] as const)
    : todo.state === 'blocked' && todo.blockedBy === 'failure'
      ? (['✕', 'text-danger'] as const)
      : todo.statusCodes?.some(
            (code) =>
              code.code === 'todo.waitingOn' ||
              (code.code.startsWith('queue.waitingOn.') && !WORKING_LABELS.has(code.code))
          )
        ? (['◷', 'text-fg-muted'] as const)
        : marks[todo.state];
  const [controlError, setControlError] = useState<string | null>(null);
  const [confirmDesktopOff, setConfirmDesktopOff] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const control = (choice: NeoTodoControl) => {
    setControlError(null);
    void onControl?.(todo, choice).catch((cause: unknown) =>
      setControlError(cause instanceof Error ? cause.message : t('todo.controlFailed'))
    );
  };
  const controls = onControl && neoTodoControllable(todo);
  const detailId = `${anchorPrefix}neo-todo-detail-${todo.id}`;
  const detail = neoTodoDetail(todo);
  const nextAction = neoTodoNextAction(todo);
  const lifecycle =
    expanded &&
    (
      [
        { at: todo.finishedAt, label: 'time.finished' },
        { at: todo.startedAt, label: 'time.started' },
        { at: todo.createdAt, label: 'time.created' },
      ] satisfies { at: number | null; label: MessageKey }[]
    ).find(({ at }) => neoRelativeTime(at, neoNow.peek(), locale.peek()));
  const plainStatus =
    number === undefined &&
    todo.statusCodes?.length === 1 &&
    PLAIN_STATUS.has(todo.statusCodes[0].code);
  const desktopEditable =
    number === undefined &&
    !!onDesktopControl &&
    !!todo.desktopApps?.length &&
    !todo.worker?.daemon &&
    ['todo', 'doing', 'blocked'].includes(todo.state);
  const desktopOn = desktopEditable && todo.named?.desktopControl !== false;
  const dim = todo.state === 'done' ? 'opacity-60 ' : '';
  const setDesktop = (on: boolean) => onDesktopControl?.(todo.id, on);
  const desktopTitle = t('todo.desktopOnTitle', {
    apps: withBrowserHelpers(todo.desktopApps ?? [])
      .map((app) => app.name)
      .join(', '),
  });
  const menu = [
    ...(desktopEditable
      ? [
          {
            label: t(desktopOn ? 'todo.desktopOff' : 'todo.desktopOn'),
            onClick: () => setDesktop(!desktopOn),
            disabled,
          },
          ...(controls ? [{ type: 'divider' as const }] : []),
        ]
      : []),
    ...(controls
      ? [
          { label: t('todo.markDone'), onClick: () => control({ kind: 'done' }), disabled },
          ...(neoTodoHoldable(todo)
            ? [
                {
                  label: t(todo.startedAt === null ? 'todo.hold' : 'todo.pause'),
                  onClick: () => control({ kind: 'hold' }),
                  disabled,
                },
              ]
            : []),
          ...(neoTodoResumable(todo)
            ? [{ label: t('todo.resume'), onClick: () => control({ kind: 'resume' }), disabled }]
            : []),
          { type: 'divider' as const },
          ...NEO_TODO_PRIORITIES.map((priority) => ({
            label: t('todo.priorityItem', { priority: t(PRIORITY_LABELS[priority]) }),
            icon: <span aria-hidden="true">{priority === todo.priority ? '✓' : ''}</span>,
            onClick: () =>
              priority === todo.priority ? undefined : control({ kind: 'priority', priority }),
            disabled,
          })),
          { type: 'divider' as const },
          {
            label: t('todo.cancel'),
            onClick: () => control({ kind: 'cancel' }),
            danger: true,
            disabled,
          },
        ]
      : []),
    ...(onControl && todo.worker && todo.link && todo.state !== 'removed'
      ? [
          ...(controls || desktopEditable ? [{ type: 'divider' as const }] : []),
          { label: t('chat.archive'), onClick: () => setConfirmArchive(true), disabled },
        ]
      : []),
  ];
  const head = (
    <>
      <span
        class={`break-words ${todo.state === 'removed' ? 'text-fg-faint line-through' : 'font-medium text-fg'} ${number === undefined ? 'text-base' : ''}`}
      >
        <CardFileText text={todo.title} kind="todo" id={todo.id} />
      </span>
      {todo.priority !== 'normal' && neoTodoControllable(todo) && (
        <span
          data-todo-priority={todo.priority}
          class={`ml-1.5 rounded border border-current px-1 text-xs font-semibold ${todo.priority === 'low' ? 'text-fg-muted' : 'text-warning'}`}
        >
          {t(PRIORITY_LABELS[todo.priority])}
        </span>
      )}
      {todo.worker && (
        <span
          data-worker-label
          title={todo.worker.label}
          class="block break-words text-xs text-fg-muted"
        >
          {workerEngine(todo.worker.adapter)} · {todo.worker.daemon ?? t('worker.thisMachine')}
          {activity && (
            <>
              {' '}
              · <span>{t(activity)}</span>
            </>
          )}
        </span>
      )}
      {!plainStatus && (
        <span
          data-todo-status
          class={`block ${onToggle && !expanded ? 'truncate' : 'break-words'} text-xs ${number === undefined && todo.state === 'blocked' ? 'text-warning' : 'text-fg-muted'}`}
        >
          <CardFileText
            kind="todo"
            id={todo.id}
            text={
              number === undefined
                ? neoTodoStatus(todo)
                : todo.doneWhen
                  ? t('todo.doneWhen', { doneWhen: todo.doneWhen })
                  : ''
            }
          />
        </span>
      )}
    </>
  );
  return (
    <div
      id={`${anchorPrefix}neo-ref-todo-${todo.id}`}
      data-ask-todo={todo.id}
      data-todo-state={todo.state}
      class={`grid min-w-0 grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-2.5 text-sm ${number === undefined ? 'py-2.5' : 'py-1'}`}
    >
      <span
        aria-hidden="true"
        data-todo-mark
        class={`${dim}flex w-4 shrink-0 items-center justify-center font-semibold ${number === undefined ? 'h-6 text-xs' : 'h-5'} ${color}`}
      >
        {number ??
          (mark === '●' ? (
            <span class="h-2 w-2 rounded-full bg-current" />
          ) : mark === '○' ? (
            <span class="h-2 w-2 rounded-full border-[1.5px] border-current" />
          ) : (
            mark
          ))}
      </span>
      <div class={`${dim}min-w-0 flex-1`}>
        {onToggle ? (
          <div class="relative min-w-0">
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={detailId}
              aria-label={t(expanded ? 'todo.hideDetails' : 'todo.showDetails', {
                title: todo.title,
              })}
              onClick={() => onToggle(todo.id)}
              class="absolute inset-0 block w-full rounded text-left focus-visible:outline-accent"
            />
            <div data-todo-head class="pointer-events-none relative min-w-0">
              {head}
            </div>
          </div>
        ) : (
          <div class="block w-full min-w-0 text-left">{head}</div>
        )}
        {controls && neoTodoResumable(todo) && (
          <button
            type="button"
            data-todo-resume
            disabled={disabled}
            onClick={() => control({ kind: 'resume' })}
            class="mt-1 rounded-lg border border-line px-2 py-0.5 text-xs font-medium text-fg hover:bg-fill-soft disabled:opacity-50"
          >
            {t('todo.resume')}
          </button>
        )}
        {(!onToggle || expanded) && (
          <div id={detailId} data-todo-details={onToggle ? '' : undefined} class="flow-root">
            {expanded && lifecycle && (
              <div class="neo-time-line">
                {t(lifecycle.label)} · <NeoTime at={lifecycle.at} label={lifecycle.label} />
              </div>
            )}
            <div class="contents [&>p:last-child]:inline [&>span:last-child]:inline">
              {onToggle &&
                detail.map((text) => (
                  <p key={text} class="mt-1 whitespace-pre-wrap break-words text-xs text-fg-muted">
                    <CardFileText text={text} kind="todo" id={todo.id} />
                  </p>
                ))}
              <ArtifactCards artifacts={todo.artifacts} />
              {number === undefined && nextAction && (
                <span data-todo-next-action class="block break-words text-xs text-fg-muted">
                  <CardFileText
                    text={t('todo.nextAction', { action: nextAction })}
                    kind="todo"
                    id={todo.id}
                  />
                </span>
              )}
            </div>
          </div>
        )}
        <FileReferenceCards
          source={{ kind: 'todo', id: todo.id }}
          ownerHome={todo.worker?.daemon ? null : undefined}
          media={todo.media}
          text={[
            todo.title,
            number === undefined ? neoTodoStatus(todo) : todo.doneWhen,
            ...(onToggle && expanded ? detail : []),
            ...((!onToggle || expanded) && number === undefined ? [nextAction ?? ''] : []),
          ].join('\n')}
        />
        {controlError && (
          <p role="alert" data-todo-control-error class="mt-1 break-words text-xs text-danger">
            {controlError}
          </p>
        )}
      </div>
      {((todo.link && todo.state !== 'removed' && onOpen) || menu.length > 0 || desktopOn) && (
        <div class="flex shrink-0 items-center justify-end gap-2 self-start">
          {desktopOn && (
            <button
              type="button"
              data-todo-desktop
              title={desktopTitle}
              aria-label={desktopTitle}
              disabled={disabled}
              onClick={() => setConfirmDesktopOff(true)}
              class="inline-flex shrink-0 items-center rounded-lg border border-transparent px-1.5 py-1 text-[var(--neo-desktop-control)] hover:border-line focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              <NeoDesktopIcon />
            </button>
          )}
          {confirmDesktopOff && (
            <ConfirmModal
              isOpen
              onClose={() => setConfirmDesktopOff(false)}
              onConfirm={() => {
                setConfirmDesktopOff(false);
                setDesktop(false);
              }}
              title={t('todo.desktopOffConfirmTitle')}
              message={t('todo.desktopOffConfirmBody', { title: todo.title })}
              confirmText={t('todo.desktopOffConfirm')}
              cancelText={t('artifact.cancel')}
              confirmButtonVariant="primary"
            />
          )}
          {confirmArchive && todo.worker && (
            <ConfirmModal
              isOpen
              onClose={() => setConfirmArchive(false)}
              onConfirm={() => {
                setConfirmArchive(false);
                void archiveChat(todo.worker!);
              }}
              title={t('chat.archiveConfirmTitle')}
              message={t('chat.archiveConfirmBody')}
              confirmText={t('chat.archive')}
              cancelText={t('artifact.cancel')}
            />
          )}
          {todo.link &&
            todo.state !== 'removed' &&
            onOpen &&
            (todo.worker?.adapter === 'claude-desktop' ? (
              <NeoPublicationSession
                session={todo.worker}
                label={t('todo.openTitle', { title: todo.title })}
                onOpen={onOpen}
              />
            ) : (
              <NeoSessionOpen
                kind={neoSessionKind(todo.worker?.adapter, todo.link)}
                label={t('todo.openTitle', { title: todo.title })}
                onOpen={() => {
                  onOpen(todo.link!, todo.worker?.label ?? todo.title);
                  void noteOtherMachine(todo.link!, todo.worker);
                }}
              />
            ))}
          {menu.length > 0 && (
            <Dropdown
              position="right"
              items={menu}
              trigger={
                <IconButton
                  title={t('todo.actions', { title: todo.title })}
                  size="sm"
                  class="text-fg-faint"
                >
                  <NeoMoreIcon />
                </IconButton>
              }
            />
          )}
        </div>
      )}
    </div>
  );
}, sameTodoRow);

function QuestionMarkdown({ question, content }: { question: NeoQuestionEntry; content: string }) {
  const references = useMemo(
    () =>
      previewLinkedReferenceCandidates(content)
        .filter((item) => item.kind === 'local')
        .map((item) => item.reference),
    [content]
  );
  return (
    <MarkdownRenderer
      referenceHome={question.sourceSession?.daemon ? null : undefined}
      content={content}
      references={references}
      referenceSource={{ kind: 'question', id: question.id }}
      class="neo-markdown neo-markdown-assistant min-w-0 text-sm leading-relaxed"
    />
  );
}

function QuestionAction({ question }: { question: NeoQuestionEntry }) {
  if (!question.action) return null;
  const {
    call: { tool, args },
    snapshot,
  } = question.action;
  return (
    <div class="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere]">
      <p class="whitespace-pre-wrap">{question.text}</p>
      <p class="font-mono">{tool}</p>
      <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono">
        {Object.entries(args).map(([key, value]) => (
          <div key={key} class="contents">
            <dt class="text-fg-muted">{key}</dt>
            <dd class="whitespace-pre-wrap">
              {typeof value === 'string' ? value : JSON.stringify(value)}
            </dd>
          </div>
        ))}
      </dl>
      {snapshot && 'window' in snapshot && (
        <div class="space-y-1 whitespace-pre-wrap">
          {snapshot.window && <p class="font-medium">{snapshot.window}</p>}
          <strong class="block">{snapshot.target.label || snapshot.target.role}</strong>
          <ul>
            {snapshot.rows.map(({ role, label, value }, index) => (
              <li key={index}>
                {label || role}
                {value && value !== label && <span class="block">{value}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!snapshot && question.state === 'open' && (
        <p class="text-fg-muted">{t('question.actionReviewOnly')}</p>
      )}
    </div>
  );
}

function SettledQuestionBody({ question: stored }: { question: NeoQuestionEntry }) {
  const question = useMemo(() => neoDisplayed(stored), [stored]);
  const text = neoQuestionText(question);
  const preview = text.match(/^.{0,300}/su)?.[0] ?? '';
  const clipped = preview.length < text.length;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  if (question.action) return <QuestionAction question={question} />;
  return (
    <>
      <QuestionMarkdown question={question} content={clipped ? `${preview.trimEnd()} …` : text} />
      {clipped && (
        <button
          ref={trigger}
          type="button"
          class={neoPlainClass}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          {t('question.readAll')}
        </button>
      )}
      {open && (
        <Modal isOpen onClose={close} title={t('question.readAll')} size="xl">
          <QuestionMarkdown question={question} content={text} />
        </Modal>
      )}
      <QuestionDocument question={question} />
      <FileReferenceCards
        source={{ kind: 'question', id: question.id }}
        ownerHome={question.sourceSession?.daemon ? null : undefined}
        media={question.media}
        text={[neoQuestionText(question), question.document ?? ''].join('\n')}
      />
      <ArtifactCards
        artifacts={question.artifacts}
        source={{ kind: 'question', id: question.id }}
      />
    </>
  );
}

function QuestionDocument({ question }: { question: NeoQuestionEntry }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  if (!question.document) return null;
  const label = t(question.confirm ? 'question.document' : 'question.report');
  return (
    <>
      <button ref={trigger} type="button" class={neoPlainClass} onClick={() => setOpen(true)}>
        {label}
      </button>
      <Modal isOpen={open} onClose={close} title={label} size="xl">
        <pre class="whitespace-pre-wrap break-words text-sm text-fg">
          <CardFileText text={question.document} kind="question" id={question.id} onOpen={close} />
        </pre>
      </Modal>
    </>
  );
}

function AttachCommand({ job }: { job: string }) {
  const command = `claude attach ${job}`;
  return (
    <button
      type="button"
      class={neoSecondaryClass}
      title={command}
      onClick={() => {
        void copyToClipboard(command).then((copied) => {
          if (copied) toast.success(t('question.attachCopied', { command }));
          else toast.error(command);
        });
      }}
    >
      {t('question.copyAttach')}
    </button>
  );
}

export type CardAnswer = NeoQuestionAnswer | { answer: [string]; confirmedCombined: true };

const desktopProposal = (question: NeoQuestionEntry) =>
  question.kind === 'yesno' &&
  !!question.textCodes?.some(({ code }) => /^question\.proposal\w*Apps$/.test(code));

export const AcceptedAnswers = createContext<ReadonlyMap<string, NeoQuestionAnswer>>(new Map());

export function QuestionBox({
  question: stored,
  disabled,
  onAnswer,
  onDiscard,
  onReply,
  onOpen,
  hold,
  anchored = true,
}: {
  question: NeoQuestionEntry;
  disabled?: boolean;
  onAnswer: (answer: CardAnswer) => Promise<void> | void;
  onDiscard?: () => void;
  onReply?: () => void;
  onOpen?: (link: string, title: string) => void;
  hold?: { held: boolean; toggle: () => void };
  anchored?: boolean;
}) {
  const question = useMemo(() => neoDisplayed(stored), [stored]);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const discard = onDiscard && question.discardAction;
  const confirming = useSignal(false);
  const choose = async (option: string, index: number) => {
    if (confirming.value) return;
    if (index !== 0 || !question.action?.confirm) return onAnswer([option]);
    const { confirmText } = question.action;
    if (!confirmText) return;
    confirming.value = true;
    try {
      const confirmed = await confirmCombinedAction(confirmText);
      if (confirmed === undefined) toast.error(t('question.updateDesktop'));
      else if (confirmed) await onAnswer({ answer: [option], confirmedCombined: true });
    } catch {
      toast.error(t('todo.controlFailed'));
    } finally {
      confirming.value = false;
    }
  };
  const [picked, setPicked] = useState<string[]>([]);
  const answer = useContext(AcceptedAnswers)?.get(question.id);
  if (answer !== undefined)
    return (
      <p role="status" class="mt-3 break-words text-sm text-fg-muted">
        {t('ask.answered')} ·{' '}
        {neoQuestionAnswerLabel({ ...question, answer, answeredBy: 'button' }, [])}
      </p>
    );
  const held = hold ? hold.held : question.heldAt;
  const desktop = desktopProposal(stored);
  const toggle = (value: string, on: boolean) =>
    setPicked((current) => (on ? [...current, value] : current.filter((item) => item !== value)));
  return (
    <div
      id={anchored ? `neo-ref-question-${question.id}` : undefined}
      data-ask-question={question.id}
      data-question-kind={question.kind}
      class="mt-3 rounded-[10px] bg-warning/10 px-2.5 py-2"
    >
      <div class="neo-time-line neo-question-time">
        <span class={held ? undefined : 'neo-waiting'}>
          {t(held ? 'queue.onHold' : 'time.waiting')}
        </span>
        <NeoTime at={question.createdAt} />
        {question.sourceSession?.attach && !question.sourceSession.link && (
          <span class="ml-auto flex" data-question-source>
            <AttachCommand job={question.sourceSession.attach} />
          </span>
        )}
        {question.sourceSession &&
          (question.sourceSession.link || question.sourceSession.adapter === 'claude-desktop') &&
          onOpen && (
            <span class="ml-auto flex" data-question-source>
              {question.sourceSession.adapter === 'claude-desktop' ? (
                <NeoPublicationSession session={question.sourceSession} onOpen={onOpen} />
              ) : (
                <button
                  type="button"
                  class={neoSecondaryClass}
                  aria-label={t('question.openSessionTitle', {
                    name: question.sourceSession.name ?? question.sourceSession.id,
                  })}
                  onClick={() => {
                    onOpen(question.sourceSession!.link!, question.sourceSession!.label);
                    void noteOtherMachine(question.sourceSession!.link!, question.sourceSession);
                  }}
                >
                  <NeoSessionMark
                    kind={neoSessionKind(
                      question.sourceSession.adapter,
                      question.sourceSession.link
                    )}
                  />
                  {t('question.open')}
                </button>
              )}
            </span>
          )}
      </div>
      {question.action ? (
        <QuestionAction question={question} />
      ) : (
        <>
          <QuestionMarkdown question={question} content={neoQuestionText(question)} />
          <QuestionDocument question={question} />
          <FileReferenceCards
            source={{ kind: 'question', id: question.id }}
            ownerHome={question.sourceSession?.daemon ? null : undefined}
            media={question.media}
            text={[neoQuestionText(question), question.document ?? ''].join('\n')}
          />
        </>
      )}
      <ArtifactCards
        artifacts={question.artifacts}
        source={{ kind: 'question', id: question.id }}
      />
      {question.kind === 'choice' && question.multiple && (
        <div class="mt-2 space-y-1">
          {(question.options ?? []).map((option, index) => (
            <label
              key={option}
              data-choice-option
              class="flex min-w-0 max-w-full items-start gap-2 text-sm [overflow-wrap:anywhere]"
            >
              <input
                type="checkbox"
                class="mt-1 shrink-0"
                checked={picked.includes(option)}
                onChange={(event) => toggle(option, (event.target as HTMLInputElement).checked)}
              />
              <ChoiceOptionText question={question} option={option} index={index} />
            </label>
          ))}
        </div>
      )}
      {question.kind === 'choice' && !question.multiple && (
        <div class="mt-2 flex flex-col items-stretch gap-2">
          {(question.options ?? []).map((option, index) => (
            <button
              key={option}
              type="button"
              data-choice-option
              class={choiceClass}
              disabled={
                disabled ||
                confirming.value ||
                (index === 0 && !!question.action?.confirm && !question.action.confirmText)
              }
              onClick={() => void choose(option, index)}
            >
              <ChoiceOptionText question={question} option={option} index={index} />
            </button>
          ))}
        </div>
      )}
      {desktop && <p class="mt-2 text-sm [overflow-wrap:anywhere]">{t('question.desktopTask')}</p>}
      <div class="mt-2 flex flex-wrap items-center justify-end gap-2">
        {hold && (
          <button
            type="button"
            class={`${neoPlainClass} mr-auto`}
            disabled={disabled}
            onClick={hold.toggle}
          >
            {t(hold.held ? 'queue.takeBack' : 'queue.hold')}
          </button>
        )}
        {discard && (
          <button
            type="button"
            class={neoPlainClass}
            disabled={disabled}
            onClick={() => setConfirmDiscard(true)}
          >
            {t('question.daemonRemove')}
          </button>
        )}
        {discard && confirmDiscard && (
          <ConfirmModal
            isOpen
            onClose={() => setConfirmDiscard(false)}
            onConfirm={() => {
              setConfirmDiscard(false);
              onDiscard();
            }}
            title={t('question.daemonRemove')}
            message={t('question.retired', { question: neoQuestionText(question) })}
            confirmText={t('question.confirm')}
            cancelText={t('question.cancel')}
            isLoading={disabled}
          />
        )}
        <button
          type="button"
          class={question.kind === 'reply' ? outlineClass : neoPlainClass}
          disabled={disabled || !onReply}
          onClick={onReply}
        >
          {t('question.reply')}
        </button>
        {question.kind === 'yesno' && (
          <>
            <button
              type="button"
              class={outlineClass}
              disabled={disabled}
              onClick={() => onAnswer('no')}
            >
              {question.noLabel ?? t('question.cancel')}
            </button>
            <button
              type="button"
              class={neoPrimaryClass}
              disabled={disabled}
              onClick={() => onAnswer('yes')}
            >
              {question.yesLabel ?? t('question.confirm')}
            </button>
          </>
        )}
        {question.kind === 'choice' && question.multiple && (
          <button
            type="button"
            class={neoPrimaryClass}
            disabled={disabled}
            onClick={() => onAnswer(picked)}
          >
            {t('question.confirm')}
          </button>
        )}
      </div>
    </div>
  );
}

export function NeoAskTodos({
  entry: received,
  workerActivity,
  focusedItem,
  disabled,
  onAnswer,
  onDiscard,
  onReply,
  onHold,
  onReplyAsk,
  onOpen,
  onSettle,
  onLoadDone,
  onLoadDetails,
  onTopic,
  onControl,
  onDesktopControl,
  hideOpenCards,
  onDetails,
}: {
  entry: NeoAskEntry;
  workerActivity?: WorkerActivity;
  hideOpenCards?: boolean;
  onDetails?: (entry: NeoAskEntry) => void;
  onControl?: (todo: NeoTodoEntry, control: NeoTodoControl) => Promise<void>;
  onDesktopControl?: (todoId: string, on: boolean) => void;
  focusedItem?: { questionId?: string; todoId?: string };
  disabled?: boolean;
  onAnswer: (questionId: string, answer: CardAnswer) => Promise<void> | void;
  onDiscard?: (questionId: string) => void;
  onReply?: (question: NeoQuestionEntry) => void;
  onHold?: (questionId: string, held: boolean) => void;
  onReplyAsk?: () => void;
  onOpen?: (link: string, title: string) => void;
  onSettle?: (status: 'done' | 'dropped') => void | Promise<void>;
  onLoadDone?: (askId: string, offset: number) => Promise<NeoDoneTodosPage>;
  onLoadDetails?: (askId: string) => Promise<NeoAskEntry>;
  onTopic?: (topic: string) => void;
}) {
  const [details, setDetails] = useState<NeoAskEntry | null>(null);
  const [readRevision, setReadRevision] = useState<number | null>(null);
  const pendingDetail = useRef<{ revision: number } | null>(null);
  const entry =
    received.summary && details?.ask.id === received.ask.id
      ? {
          ...details,
          state: received.state,
          doneCount: received.doneCount,
          ask: { ...details.ask, title: received.ask.title, status: received.ask.status },
        }
      : received;
  const [detailError, setDetailError] = useState('');
  const cardRef = useRef<HTMLElement>(null);
  const allButton = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const focusedQuestionId = focusedItem?.questionId;
  const focusedQuestionState = entry.questions.find(
    (question) => question.id === focusedQuestionId
  )?.state;
  const focusedTodoId = focusedItem?.todoId;
  const focusedTodoState = entry.todos.find((todo) => todo.id === focusedTodoId)?.state;
  useEffect(() => {
    if (
      (focusedQuestionId && focusedQuestionState && focusedQuestionState !== 'open') ||
      (focusedTodoId && (focusedTodoState === 'done' || focusedTodoState === 'removed'))
    )
      setOpen(true);
  }, [focusedItem, focusedQuestionState, focusedTodoState]);
  const [paged, setPaged] = useState<NeoTodoEntry[]>([]);
  const [stalled, setStalled] = useState(false);
  const [paging, setPaging] = useState(false);
  const [doneError, setDoneError] = useState<string | null>(null);
  const [settleError, setSettleError] = useState<string | null>(null);
  const settle = async (status: 'done' | 'dropped') => {
    setSettleError(null);
    try {
      await onSettle?.(status);
    } catch (cause) {
      setSettleError(cause instanceof Error ? cause.message : t('ask.settleFailed'));
    }
  };
  const { ask, todos } = entry;
  const topicLabel = neoTopicLabel(ask);
  const { expanded, setExpanded } = useExpandedTodos(ask.sessionId, ask.id);
  const latest = useRef({ onControl, onOpen, onDesktopControl, expanded, setExpanded });
  const rowHandlers = useMemo(
    () => ({
      control: (todo: NeoTodoEntry, control: NeoTodoControl) =>
        latest.current.onControl!(todo, control),
      open: (link: string, title: string) => latest.current.onOpen!(link, title),
      openFromAll: (link: string, title: string) => {
        setOpen(false);
        latest.current.onOpen!(link, title);
      },
      desktop: (todoId: string, on: boolean) => latest.current.onDesktopControl!(todoId, on),
      toggle: (todoId: string) => {
        const { expanded: ids, setExpanded: save } = latest.current;
        save(ids.includes(todoId) ? ids.filter((id) => id !== todoId) : [...ids, todoId]);
      },
    }),
    []
  );
  const readingDetails =
    open ||
    !!focusedItem ||
    expanded.length > 0 ||
    (received.summary?.openQuestionCount ?? 0) > 0 ||
    !!details?.questions.some((question) => question.state === 'open');
  useEffect(() => {
    setReadRevision(null);
    return () => {
      pendingDetail.current = null;
    };
  }, [received.ask.id, readingDetails]);
  useEffect(() => {
    if (
      !received.summary ||
      !onLoadDetails ||
      !readingDetails ||
      pendingDetail.current ||
      (readRevision !== null && readRevision >= received.ask.updatedAt)
    )
      return;
    const ticket = { revision: received.ask.updatedAt };
    pendingDetail.current = ticket;
    setDetailError('');
    void onLoadDetails(received.ask.id).then(
      (value) => {
        if (pendingDetail.current !== ticket) return;
        pendingDetail.current = null;
        setDetails(value);
        onDetails?.(value);
        setReadRevision(Math.max(ticket.revision, value.ask.updatedAt));
      },
      (cause) => {
        if (pendingDetail.current !== ticket) return;
        pendingDetail.current = null;
        setDetailError(cause instanceof Error ? cause.message : t('ask.moreDoneFailed'));
        setReadRevision(ticket.revision);
      }
    );
  }, [
    received.ask.id,
    received.ask.updatedAt,
    !!received.summary,
    readingDetails,
    onLoadDetails,
    readRevision,
  ]);
  const asked = entry.questions
    .filter((question) => question.state === 'open' && !hideOpenCards)
    .sort(
      (a, b) =>
        Number(!!a.heldAt) - Number(!!b.heldAt) ||
        b.createdAt - a.createdAt ||
        a.id.localeCompare(b.id)
    );
  const answered = entry.questions.filter((question) => question.state === 'answered');
  const retired = entry.questions.filter((question) => question.state === 'retired');
  const knownIds = new Set(
    [...received.todos.filter((todo) => todo.state === 'done'), ...paged].map((todo) => todo.id)
  );
  const sent = todos.filter(
    (todo) => todo.state === 'done' && (!received.summary || !onLoadDone || knownIds.has(todo.id))
  );
  const knownDone = [
    ...sent,
    ...paged.filter((todo) => !todos.some((other) => other.id === todo.id)),
  ];
  const hiddenDone = entry.doneCount - knownDone.length;
  const live = todos.filter((todo) => todo.state !== 'removed' && todo.state !== 'done');
  const showMoreDone = () => {
    if (knownDone.length >= entry.doneCount || !onLoadDone || paging) return;
    setPaging(true);
    setDoneError(null);
    void onLoadDone(ask.id, stalled ? 0 : knownDone.length)
      .then((page) => {
        if (!page.ok) return setDoneError(t('ask.moreDoneRefused', { reason: page.reason }));
        const merged = neoDonePageMerge(paged, knownDone, page.todos, stalled);
        setPaged(merged.paged);
        setStalled(merged.stalled);
      })
      .catch(() => setDoneError(t('ask.moreDoneFailed')))
      .finally(() => setPaging(false));
  };
  useEffect(() => {
    if (
      open &&
      !paging &&
      !stalled &&
      !doneError &&
      hiddenDone > 0 &&
      (knownDone.length === 0 ||
        (focusedTodoState === 'done' && !knownDone.some((todo) => todo.id === focusedTodoId)))
    )
      showMoreDone();
  }, [open, paging, stalled, doneError, knownDone.length, focusedTodoId, focusedTodoState]);
  useEffect(() => {
    let restore = () => {};
    const frame = requestAnimationFrame(() => {
      const anchor = focusedQuestionId
        ? `neo-ref-question-${focusedQuestionId}`
        : focusedTodoId
          ? `neo-ref-todo-${focusedTodoId}`
          : null;
      const target =
        anchor &&
        ((open && document.getElementById(`all-${anchor}`)) || document.getElementById(anchor));
      if (
        !target ||
        (!cardRef.current?.contains(target) &&
          !target.closest('[data-neo-cards]') &&
          target.closest('[role="dialog"]')?.getAttribute('data-testid') !==
            `neo-ask-all-${received.ask.id}`)
      )
        return;
      const prior = target.getAttribute('tabindex');
      target.tabIndex = -1;
      target.dataset.cardReplyFocus = 'true';
      target.classList.add('ring-2', 'ring-accent');
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'center' });
      restore = () => {
        delete target.dataset.cardReplyFocus;
        target.classList.remove('ring-2', 'ring-accent');
        if (prior === null) target.removeAttribute('tabindex');
        else target.setAttribute('tabindex', prior);
      };
    });
    return () => {
      cancelAnimationFrame(frame);
      restore();
    };
  }, [open, focusedItem, focusedQuestionState, focusedTodoState, knownDone.length]);
  const listed = live;
  const [rowLimit, setRowLimit] = useState(TODO_ROW_PAGE);
  const moreRows = useRef<HTMLButtonElement>(null);
  const shownRows = listed.slice(
    0,
    Math.max(rowLimit, listed.findIndex((todo) => todo.id === focusedTodoId) + 1)
  );
  const hiddenRows = listed.length - shownRows.length;
  const nextLimit = shownRows.length + TODO_ROW_PAGE;
  const revealMore = (moveFocus: boolean) => {
    const next = listed[shownRows.length];
    setRowLimit(nextLimit);
    if (!moveFocus || !next || hiddenRows > TODO_ROW_PAGE) return;
    requestAnimationFrame(() => {
      const row = document.getElementById(`neo-ref-todo-${next.id}`);
      if (!row) return;
      row.tabIndex = -1;
      row.focus();
    });
  };
  const reveal = useRef(revealMore);
  reveal.current = revealMore;
  useEffect(() => {
    const element = moreRows.current;
    if (!element || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting))
          reveal.current(document.activeElement === element);
      },
      { root: scrollRoot(element), rootMargin: '800px' }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [hiddenRows > 0, nextLimit]);
  const focused = ask.focusedSession;
  const focusedDesktop = focused?.adapter === 'claude-desktop';
  const isFocusedDesktopWorker = (worker: NeoTodoEntry['worker']) =>
    worker?.adapter === 'claude-desktop' &&
    worker.id === focused?.id &&
    worker.daemon === focused.daemon;
  const focusedFallback =
    focused &&
    (focused.link || focusedDesktop) &&
    onOpen &&
    !entry.questions.some(
      ({ state, sourceSession: source }) =>
        state === 'open' &&
        (focusedDesktop ? isFocusedDesktopWorker(source) : source?.link === focused.link)
    ) &&
    !listed.some(
      ({ link, worker }) =>
        link && (focusedDesktop ? isFocusedDesktopWorker(worker) : link === focused.link)
    )
      ? focused
      : null;
  const removed = todos.filter((todo) => todo.state === 'removed');
  const itemCount = received.summary
    ? received.summary.todoCount +
      received.summary.questionCount -
      received.summary.openQuestionCount
    : todos.filter((todo) => todo.state !== 'done').length +
      entry.doneCount +
      answered.length +
      retired.length;
  const closeAll = () => {
    setOpen(false);
    requestAnimationFrame(() => allButton.current?.focus());
  };
  latest.current = { onControl, onOpen, onDesktopControl, expanded, setExpanded };
  const renderTodo = (todo: NeoTodoEntry, anchorPrefix = '', inAll = false) => (
    <TodoRow
      key={todo.id}
      todo={todo}
      activity={todo.worker ? workerActivityLabel(workerActivity, todo.worker) : undefined}
      anchorPrefix={anchorPrefix}
      disabled={disabled}
      onControl={onControl && rowHandlers.control}
      onOpen={onOpen && (inAll ? rowHandlers.openFromAll : rowHandlers.open)}
      expanded={expanded.includes(todo.id)}
      onDesktopControl={onDesktopControl && rowHandlers.desktop}
      onToggle={entry.summary || neoTodoHasMore(todo) ? rowHandlers.toggle : undefined}
    />
  );
  const [label, tone, weight] = states[entry.state];
  const created = neoRelativeTime(ask.createdAt, neoNow.value, locale.value);
  const todoCount = todos.filter(
    (todo) => todo.state !== 'removed' && todo.state !== 'done'
  ).length;
  const openQuestions =
    received.summary?.openQuestionCount ??
    entry.questions.filter((question) => question.state === 'open').length;
  return (
    <article
      ref={cardRef}
      aria-label={ask.title}
      id={`neo-ref-ask-${ask.id}`}
      data-ask={ask.id}
      data-ask-state={entry.state}
      class={neoCardClass}
    >
      <div class="flex items-start gap-3">
        <div class="flex min-w-0 flex-1 items-start gap-2">
          <h3 class="line-clamp-3 min-w-0 break-words text-lg font-semibold leading-snug">
            {ask.title}
          </h3>
          {ask.topic && topicLabel && (
            <button
              type="button"
              disabled={!onTopic || !ask.topicKey}
              onClick={() => ask.topicKey && onTopic?.(ask.topicKey)}
              data-topic-swatch
              class="mt-0.5 max-w-[40%] shrink-0 rounded-full border px-2.5 py-0.5 text-xs font-medium enabled:hover:opacity-80"
              style={{ borderColor: neoTopicColor(ask.topic), color: neoTopicColor(ask.topic) }}
            >
              <span class="block truncate">{topicLabel}</span>
            </button>
          )}
        </div>
        <Dropdown
          position="right"
          items={[
            {
              label: t('ask.copyLink'),
              onClick: () => {
                const title = ask.title.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>]/g, '\\$&');
                const shareOrigin = systemState.peek()?.shareOrigin;
                const origin = shareOrigin ?? location.origin;
                void copyToClipboard(`[${title}](${origin}/ask/${ask.id}.md)`).then((copied) => {
                  if (copied)
                    toast.success(t(shareOrigin ? 'ask.linkCopied' : 'ask.windowLinkCopied'));
                });
              },
            },
            ...(onReplyAsk ? [{ label: t('chat.reply'), onClick: onReplyAsk, disabled }] : []),
            ...(onSettle && ask.status === 'open'
              ? [
                  { label: t('ask.markDone'), onClick: () => void settle('done'), disabled },
                  {
                    label: t('ask.drop'),
                    onClick: () => void settle('dropped'),
                    danger: true,
                    disabled,
                  },
                ]
              : []),
          ]}
          trigger={
            <IconButton title={t('ask.actions')} size="sm" class="text-fg-faint">
              <NeoMoreIcon />
            </IconButton>
          }
        />
      </div>
      {detailError && !open && (
        <p role="alert" class="mt-2 text-sm text-danger">
          {detailError}
        </p>
      )}
      <p
        data-ask-status
        title={created ? `${t('time.created')} · ${created.full}` : undefined}
        class="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-fg-muted"
      >
        <span class={`${tone} ${weight}`}>{t(label)}</span>
        {todoCount > 0 && <span>· {t('ask.todoCount', { count: String(todoCount) })}</span>}
        {openQuestions > 0 && (
          <span>· {t('ask.questionsWaiting', { count: String(openQuestions) })}</span>
        )}
      </p>
      {ask.doneWhen && (
        <p class="mt-1 break-words text-sm text-fg-muted" data-ask-done-when>
          <span class="font-medium">{t('goals.doneWhen')}: </span>
          {ask.doneWhen}
        </p>
      )}
      {ask.focusedSession && (
        <div class="mt-2 flex flex-wrap items-center justify-end gap-2" data-ask-focused-session>
          <span class="min-w-0 break-words text-right text-xs text-fg-muted">
            {ask.focusedSession.name ?? ask.focusedSession.id} · {ask.focusedSession.provider}
          </span>
        </div>
      )}
      {settleError && (
        <p role="alert" class="mt-2 break-words text-sm text-danger">
          {settleError}
        </p>
      )}
      {asked.map((question) => (
        <QuestionBox
          key={question.id}
          question={question}
          onOpen={onOpen}
          disabled={disabled}
          onAnswer={(answer) => onAnswer(question.id, answer)}
          onDiscard={onDiscard && (() => onDiscard(question.id))}
          onReply={onReply ? () => onReply(question) : undefined}
          hold={
            onHold && {
              held: !!question.heldAt,
              toggle: () => onHold(question.id, !question.heldAt),
            }
          }
        />
      ))}
      {listed.length > 0 && (
        <div class="mt-3" aria-label={t('ask.todos')}>
          {shownRows.map((todo) => renderTodo(todo))}
          {hiddenRows > 0 && (
            <button
              ref={moreRows}
              type="button"
              data-ask-more-todos
              class="mt-2 text-xs font-medium text-fg-muted hover:text-fg-soft"
              onClick={() => revealMore(true)}
            >
              {t('ask.moreTodos', { count: hiddenRows })}
            </button>
          )}
        </div>
      )}
      {focusedFallback && onOpen && (
        <div class="mt-3 flex justify-end" data-ask-session-open>
          {focusedDesktop ? (
            <NeoPublicationSession session={focusedFallback} onOpen={onOpen} />
          ) : (
            <NeoSessionOpen
              kind={neoSessionKind(focusedFallback.adapter, focusedFallback.link)}
              label={t('question.openSessionTitle', {
                name: focusedFallback.name ?? focusedFallback.id,
              })}
              onOpen={() => {
                onOpen(focusedFallback.link!, focusedFallback.label);
                void noteOtherMachine(focusedFallback.link!, focusedFallback);
              }}
            />
          )}
        </div>
      )}
      {open && (
        <Modal
          isOpen
          onClose={closeAll}
          title={ask.title}
          titleClass="text-lg leading-snug"
          size="xl"
          data-testid={`neo-ask-all-${ask.id}`}
        >
          {detailError && (
            <p role="alert" class="text-sm text-danger">
              {detailError}
            </p>
          )}
          {[
            { label: t('ask.inProgress'), todos: live, count: live.length, prefix: 'all-' },
            { label: t('ask.completed'), todos: knownDone, count: entry.doneCount, prefix: '' },
          ].map(
            (group) =>
              group.count > 0 && (
                <section key={group.label} aria-label={group.label} class="mt-8 first:mt-0">
                  <h3 class="mb-1 text-xs font-medium text-fg-muted">
                    {group.label} · {group.count}
                  </h3>
                  {group.todos.map((todo) => renderTodo(todo, group.prefix, true))}
                </section>
              )
          )}
          {hiddenDone > 0 && (
            <button
              type="button"
              class="mt-2 text-xs font-medium text-fg-muted hover:text-fg-soft disabled:opacity-60"
              disabled={paging}
              onClick={showMoreDone}
            >
              {t('ask.moreDone', { count: hiddenDone })}
            </button>
          )}
          {doneError && (
            <p role="alert" class="mt-1 text-xs text-danger">
              {doneError}
            </p>
          )}

          {removed.length > 0 && (
            <div class="mt-8">
              <p class="text-xs font-medium text-fg-muted">
                {t('ask.removed')} · {removed.length}
              </p>
              <ul class="mt-3 space-y-2 text-sm text-fg-muted" aria-label={t('ask.removed')}>
                {removed.map((todo) => (
                  <li
                    key={todo.id}
                    id={`neo-ref-todo-${todo.id}`}
                    data-ask-todo={todo.id}
                    data-todo-state="removed"
                    class="truncate"
                    title={`${todo.title} — ${neoTodoStatus(todo)}`}
                  >
                    <span class="line-through">{todo.title}</span> — {neoTodoStatus(todo)}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {answered.length > 0 && (
            <div class="mt-8">
              <p class="text-xs font-medium text-fg-muted">
                {t('ask.answered')} · {answered.length}
              </p>
              <ul class="mt-3 space-y-5" aria-label={t('ask.answered')}>
                {answered.map((question) => (
                  <li key={question.id} id={`neo-ref-question-${question.id}`}>
                    <div class="font-medium text-fg [&_.neo-markdown]:text-base">
                      <SettledQuestionBody question={question} />
                    </div>
                    <p data-question-answer class="mt-1.5 pl-6 text-sm text-fg-muted">
                      → {neoQuestionAnswerLabel(question, todos)}
                      {!!neoRelativeTime(question.answeredAt, neoNow.peek(), locale.value) && (
                        <span
                          data-answered-time
                          class="ml-2 inline-block align-baseline text-xs font-normal text-fg-faint [&_.neo-time-popover]:inset-x-auto [&_.neo-time-popover]:start-0 [&_.neo-time]:inline-block"
                        >
                          <NeoTime at={question.answeredAt} label="time.answered" />
                        </span>
                      )}
                    </p>
                    {question.answerProvenance && (
                      <div class="mt-2 space-y-1 border-l-2 border-line pl-3">
                        {question.answerProvenance.via !== 'neo-chat' && (
                          <p class="text-xs font-medium text-fg-soft">
                            {t('question.relayedBy', { name: question.answerProvenance.viaName })}
                          </p>
                        )}
                        <p class="whitespace-pre-wrap break-words text-sm text-fg-soft">
                          {question.answerProvenance.words}
                        </p>
                        {question.answerProvenance.via !== 'neo-chat' && (
                          <>
                            <p class="whitespace-pre-wrap break-words text-xs text-fg-faint">
                              {question.answerProvenance.where}
                            </p>
                            <p class="whitespace-pre-wrap break-words text-xs text-fg-faint">
                              {question.answerProvenance.when}
                            </p>
                          </>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {retired.length > 0 && (
            <div class="mt-8">
              <p class="text-xs font-medium text-fg-muted">
                {t('ask.retired')} · {retired.length}
              </p>
              <ul class="mt-3 space-y-5" aria-label={t('ask.retired')}>
                {retired.map((question) => (
                  <li key={question.id} id={`neo-ref-question-${question.id}`}>
                    <div class="neo-time-line neo-question-time">
                      <NeoTime at={question.createdAt} />
                    </div>
                    <SettledQuestionBody question={question} />
                    <p>
                      {t('question.retired', { question: '' })}
                      {question.retiredReason ? `: ${question.retiredReason}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {ask.outcome && (
            <div class="mt-8">
              <p class="text-xs font-medium text-fg-muted">{t('ask.outcome')}</p>
              <MarkdownRenderer
                content={ask.outcome}
                class="neo-markdown neo-markdown-assistant mt-1 min-w-0 text-sm leading-relaxed"
              />
            </div>
          )}
        </Modal>
      )}
      {(itemCount > 0 || received.summary || ask.outcome) && (
        <div class={neoFooterClass}>
          <button
            ref={allButton}
            type="button"
            data-ask-details-toggle
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            class="flex min-h-11 w-full items-center justify-center gap-2 text-sm font-medium text-accent hover:bg-fill-soft"
          >
            <span aria-hidden="true">≡</span>
            {t('ask.all', { count: itemCount })}
          </button>
        </div>
      )}
    </article>
  );
}
