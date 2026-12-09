import type { ComponentChildren } from 'preact';
import type { SessionTurnSummary } from '@hyperneo/shared';
import { useEffect, useState } from 'preact/hooks';
import { t } from '../lib/i18n/index.ts';
import { NeoIcon } from './NeoIcon.tsx';
import {
  type SessionItem,
  type SessionSteps,
  sessionClock,
  sessionDuration,
  sessionStepCounts,
} from './session-transcript.ts';

const rowClass = 'rounded-md hover:bg-[var(--neo-action-hover)]';

function Chevron({ open, small }: { open: boolean; small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      class={`inline-flex shrink-0 text-fg-faint transition-transform ${open ? '' : 'rotate-180'}`}
    >
      <NeoIcon name="chevron" class={small ? '!h-3 !w-3' : '!h-3.5 !w-3.5'} />
    </span>
  );
}

type IconName = Parameters<typeof NeoIcon>[0]['name'];

export function toolKind(
  name: string,
  running: boolean
): { icon: IconName; color: string; badge?: IconName } {
  const kind = (icon: IconName, color: string, badge?: IconName) => ({
    icon,
    color: `var(--neo-tool-${color})`,
    badge,
  });
  switch (name) {
    case 'Read':
    case 'ReadMcpResourceTool':
      return kind(running ? 'book' : 'bookText', 'read');
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return kind('pencilLine', 'edit');
    case 'Write':
      return kind('squarePen', 'edit');
    case 'Grep':
      return kind('textSearch', 'search');
    case 'Glob':
      return kind('fileSearch', 'search');
    case 'Bash':
    case 'BashOutput':
    case 'KillShell':
      return kind('terminal', 'shell');
    case 'Task':
    case 'Agent':
    case 'TaskOutput':
    case 'TaskStop':
      return kind('bot', 'agent');
    case 'WebFetch':
      return kind('globe', 'fetch', 'arrowDown');
    case 'WebSearch':
      return kind('globe', 'web-search', 'search');
    case 'TodoWrite':
      return kind('checklist', 'todo');
    case 'AskUserQuestion':
      return kind('question', 'ask');
    case 'EnterPlanMode':
    case 'ExitPlanMode':
      return kind('map', 'plan');
    default:
      return name.startsWith('mcp__') || name.startsWith('mcp:')
        ? kind('puzzle', 'mcp')
        : { icon: 'wrench', color: 'var(--fg-muted)' };
  }
}

function ToolIcon({
  name,
  running,
  isError,
}: {
  name: string;
  running: boolean;
  isError: boolean;
}) {
  if (isError)
    return (
      <span class="inline-flex w-4 shrink-0 justify-center text-danger" aria-hidden="true">
        <NeoIcon name="alert" class="!h-3.5 !w-3.5" />
      </span>
    );
  const { icon, color, badge } = toolKind(name, running);
  return (
    <span
      class={`relative inline-flex w-4 shrink-0 justify-center ${running ? 'animate-pulse' : ''}`}
      style={{ color }}
      aria-hidden="true"
      data-tool-icon={icon}
    >
      <NeoIcon name={icon} class="!h-3.5 !w-3.5" />
      {badge && (
        <span class="absolute -bottom-1 -right-0.5 inline-flex rounded-full bg-[var(--bg)] p-px">
          <NeoIcon name={badge} class="!h-2 !w-2 [stroke-width:3]" />
        </span>
      )}
    </span>
  );
}

export function NeoToolRow({
  name,
  tool,
  summary,
  result,
  isError,
}: {
  name: string;
  tool?: string;
  summary: string;
  result: string | null;
  isError: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div class={rowClass}>
      <button
        type="button"
        disabled={!result}
        aria-expanded={result ? open : undefined}
        aria-label={`${name} ${summary}`}
        onClick={() => setOpen(!open)}
        class="flex w-full min-w-0 items-center gap-2 px-1 py-1 text-left"
      >
        <ToolIcon name={tool ?? name} running={result === null} isError={isError} />
        <span class="shrink-0 text-xs font-semibold text-fg">{name}</span>
        <span class="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted">{summary}</span>
        {!!result && <Chevron open={open} small />}
      </button>
      {open && !!result && (
        <pre class="mb-1.5 ml-7 mr-1 max-h-[220px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-fg-muted">
          {result}
        </pre>
      )}
    </div>
  );
}

export function NeoThinkingRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const firstLine = text.split(/\r?\n/).find((line) => line) ?? '';
  return (
    <button
      type="button"
      disabled={!text}
      aria-expanded={open}
      onClick={() => setOpen(!open)}
      class={`${rowClass} flex w-full min-w-0 items-baseline gap-2 px-1 py-1 text-left`}
    >
      <span
        class="inline-flex w-4 shrink-0 justify-center self-center text-[var(--neo-tool-think)]"
        aria-hidden="true"
      >
        <NeoIcon name="bulb" class="!h-3.5 !w-3.5" />
      </span>
      <span class="shrink-0 text-xs font-semibold text-fg">{t('session.thinking')}</span>
      <span
        class={`min-w-0 flex-1 text-xs italic text-fg-muted ${open ? 'whitespace-pre-wrap break-words' : 'truncate'}`}
      >
        {open ? text : firstLine}
      </span>
    </button>
  );
}

function CurrentIcon({ item }: { item: SessionItem }) {
  if (item.kind.type === 'tool')
    return (
      <ToolIcon
        name={item.kind.tool ?? item.kind.name}
        running={item.kind.result === null}
        isError={item.kind.isError}
      />
    );
  if (item.kind.type !== 'thinking') return null;
  return (
    <span
      class="inline-flex w-4 shrink-0 animate-pulse justify-center text-[var(--neo-tool-think)]"
      aria-hidden="true"
    >
      <NeoIcon name="bulb" class="!h-3.5 !w-3.5" />
    </span>
  );
}

function useNow(running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

function currentLine(item: SessionItem | undefined): string {
  if (item?.kind.type === 'tool')
    return item.kind.summary ? `${item.kind.name}  ${item.kind.summary}` : item.kind.name;
  return item?.kind.type === 'thinking' ? t('session.thinkingNow') : '';
}

export function sessionStepCountsLabel(steps: SessionSteps, summary?: SessionTurnSummary): string {
  const { tools, thinking } = summary ?? sessionStepCounts(steps);
  return [
    tools ? t(tools === 1 ? 'session.toolCall' : 'session.toolCalls', { count: tools }) : null,
    thinking ? t('session.thinkingCount', { count: thinking }) : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function NeoSessionStepsLine({
  steps,
  renderStep,
  summary,
  details,
  onToggle,
}: {
  steps: SessionSteps;
  renderStep?: (item: SessionItem) => ComponentChildren;
  summary?: SessionTurnSummary;
  details?: ComponentChildren;
  onToggle?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const now = useNow(steps.running);
  const counts = sessionStepCountsLabel(steps, summary);
  const currentItem = steps.items[steps.items.length - 1];
  const tool = summary?.current;
  const current = tool
    ? `${tool.name}${tool.summary ? `  ${tool.summary}` : ''}`
    : summary?.thinking
      ? t('session.thinkingNow')
      : currentLine(currentItem);
  return (
    <div class="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        title={open ? t('session.hideSteps') : t('session.showSteps')}
        onClick={() => {
          onToggle?.();
          setOpen(!open);
        }}
        class="flex w-full min-w-0 items-center gap-2.5 rounded-md px-1 py-1 text-left hover:bg-[var(--neo-action-hover)]"
      >
        {steps.running ? (
          <span
            aria-hidden="true"
            class="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent"
          />
        ) : (
          <span class="inline-flex shrink-0 text-success" aria-hidden="true">
            <NeoIcon name="check" class="!h-3.5 !w-3.5" />
          </span>
        )}
        <span class="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span class="text-sm text-fg">
            {steps.running ? (
              <>
                {`${t('session.workingNow')} `}
                <span class="tabular-nums text-fg-muted">{sessionClock(now - steps.start)}</span>
              </>
            ) : (
              t('session.worked', { duration: sessionDuration(steps.end - steps.start) })
            )}
            {counts && <span class="text-fg-muted">{` · ${counts}`}</span>}
          </span>
          {steps.running && current && (
            <span class="flex min-w-0 items-center gap-1.5">
              {tool ? (
                <ToolIcon
                  name={tool.name}
                  running={tool.status === 'running'}
                  isError={tool.status === 'failed'}
                />
              ) : (
                currentItem && <CurrentIcon item={currentItem} />
              )}
              <span class="truncate whitespace-pre font-mono text-xs text-fg-muted">{current}</span>
              {tool && (
                <span class="shrink-0 text-xs text-fg-muted">
                  {t(`session.toolStatus.${tool.status}`)}
                </span>
              )}
            </span>
          )}
        </span>
        <Chevron open={open} />
      </button>
      {open && (
        <div class="flex flex-col gap-0.5 pl-5">
          {details ?? steps.items.map((item) => <div key={item.id}>{renderStep?.(item)}</div>)}
        </div>
      )}
    </div>
  );
}
