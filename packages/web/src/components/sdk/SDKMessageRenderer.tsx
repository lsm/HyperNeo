import type { OxapInitDetails, OxapPartialCatalog } from '@hyperneo/shared/types/oxap-harnesses';
import type {
  SessionToolChoiceKey,
  SessionToolSelection,
} from '@hyperneo/shared/types/session-tool-choice';
import { OxapToolChoice } from '../SessionToolChoices.tsx';
import type { ChatErrorRowAction } from '../ChatErrorRow.tsx';
import { ChevronRightGlyph } from '../icons/common-glyphs.tsx';
import type { JSX } from 'preact';
import { memo } from 'preact/compat';
import { useState } from 'preact/hooks';
import type {
  SDKAuthStatusMessage,
  SDKMessage,
  SDKRateLimitEvent as SDKRateLimitEventType,
  SDKTaskNotificationMessage,
  SDKTaskProgressMessage,
  SDKToolProgressMessage as SDKToolProgressMessageType,
} from '@hyperneo/shared/sdk/sdk.d.ts';
import type {
  PendingUserQuestion,
  QuestionDraftResponse,
  ResolvedQuestion,
  ChatMessage,
  HyperNeoActionMessage,
} from '@hyperneo/shared';
import {
  isSDKAssistantMessage,
  isSDKCompactBoundary,
  isSDKResultMessage,
  isSDKSystemMessage,
  isSDKSystemInit,
  isSDKToolProgressMessage,
  isSDKAuthStatusMessage,
  isSDKPromptSuggestionMessage,
  isSDKRateLimitEvent,
  isSDKToolUseSummaryMessage,
  isSDKUserMessage,
  isSDKUserMessageReplay,
  isUserVisibleMessage,
  isHyperNeoActionMessage,
  isHiddenSystemSubtype,
} from '@hyperneo/shared/sdk/type-guards';

import { SDKAssistantMessage } from './SDKAssistantMessage.tsx';
import { SDKPromptSuggestionMessage } from './SDKPromptSuggestionMessage.tsx';
import { SDKRateLimitEvent } from './SDKRateLimitEvent.tsx';
import { SDKResultMessage } from './SDKResultMessage.tsx';
import { SDKSystemMessage } from './SDKSystemMessage.tsx';
import { SDKToolUseSummaryMessage } from './SDKToolUseSummaryMessage.tsx';
import { SDKUserMessage } from './SDKUserMessage.tsx';
import { AuthStatusCard, ToolProgressCard } from './tools/index.ts';
import { SDKResumeChoiceMessage } from './SDKResumeChoiceMessage.tsx';
import { useChatDisplayMode } from './chat-display-mode.ts';
import type { MessageReplacementStatus } from '../../lib/sdk-message-replacement';
import type { StoppedEpisode } from '../../lib/stopped-error-card.ts';

type SystemInitMessage = Extract<SDKMessage, { type: 'system'; subtype: 'init' }>;

interface Props {
  message: ChatMessage;
  toolResultsMap?: Map<string, unknown>;
  toolInputsMap?: Map<string, unknown>;
  subagentMessagesMap?: Map<string, SDKMessage[]>;
  taskNotificationsMap?: Map<string, SDKTaskNotificationMessage>;
  taskProgressMap?: Map<string, SDKTaskProgressMessage>;
  foldableToolUseIds?: Set<string>;
  completedHookUuids?: Set<string>;
  replacementStatusMap?: Map<string, MessageReplacementStatus>;
  sessionInfo?: SystemInitMessage;
  sessionId?: string;
  resolvedQuestions?: Map<string, ResolvedQuestion>;
  pendingQuestion?: PendingUserQuestion | null;
  onQuestionResolved?: (
    state: 'submitted' | 'cancelled',
    responses: QuestionDraftResponse[]
  ) => void;
  onRewind?: (uuid: string) => void;
  rewindingMessageUuid?: string | null;
  taskContext?: boolean;
  showSubagentMessages?: boolean;
  flattenSubagentTools?: boolean;
  showToolResultUserMessages?: boolean;
  isRunning?: boolean;
  runningToolUseIds?: Set<string>;
  replacementStatus?: MessageReplacementStatus;
  isLiveTail?: boolean;
  stopped?: StoppedEpisode;
  errorActions?: ChatErrorRowAction[];
  disableDeliveryRetry?: boolean;
  editableOxap?: boolean;
  toolSelection?: SessionToolSelection;
}

function ReplacementStatusFrame({
  status,
  children,
}: {
  status: MessageReplacementStatus;
  children: JSX.Element;
}) {
  const isRetracted = status === 'retracted';
  return (
    <div
      class={`my-1 rounded-lg border px-2 py-1 ${
        isRetracted ? 'border-rose-500/45 bg-rose-500/5' : 'border-warning/45 bg-warning/5'
      }`}
      data-message-replacement-status={status}
    >
      <div
        class={`mb-1 text-[10px] font-semibold uppercase tracking-wide ${
          isRetracted ? 'text-cat-rose' : 'text-warning'
        }`}
      >
        {isRetracted ? 'Retracted by fallback' : 'Superseded by replacement'}
      </div>
      <div class="opacity-80">{children}</div>
    </div>
  );
}

function isSubagentMessage(
  message: SDKMessage,
  subagentMessagesMap?: Map<string, SDKMessage[]>
): boolean {
  const msgWithParent = message as SDKMessage & {
    parent_tool_use_id?: string | null;
  };
  if (msgWithParent.parent_tool_use_id) return true;
  const agentId = (message as { agent_id?: string | null }).agent_id;
  if (agentId && subagentMessagesMap?.has(agentId)) return true;
  return false;
}

function isRenderableSystemMessage(message: SDKMessage): boolean {
  if (!isSDKSystemMessage(message)) return false;
  if (isSDKSystemInit(message) && 'oxap' in message) return true;
  const subtype = (message as { subtype?: unknown }).subtype as string;
  return !isHiddenSystemSubtype(subtype);
}

function isActivityOnly(message: SDKMessage): boolean {
  if (isSDKResultMessage(message)) {
    return message.subtype === 'success' && !(message as { is_error?: boolean }).is_error;
  }
  if (isSDKCompactBoundary(message)) return false;
  if ((message as { subtype?: unknown }).subtype === 'session_writes_lost') return false;
  return (
    isSDKSystemMessage(message) ||
    isSDKToolProgressMessage(message) ||
    isSDKToolUseSummaryMessage(message)
  );
}

function isToolResultUserMessage(message: SDKMessage): boolean {
  if (!isSDKUserMessage(message) && !isSDKUserMessageReplay(message)) return false;
  const content = message.message.content;
  return (
    Array.isArray(content) &&
    content.some((block: unknown) => (block as Record<string, unknown>).type === 'tool_result')
  );
}

function PartialCatalogNote({ partial }: { partial?: OxapPartialCatalog }) {
  if (!partial) return null;
  return <div>{['Partial list', partial.reason].filter(Boolean).join(': ')}</div>;
}

function SystemInitPill({
  message,
  sessionId,
  selection,
}: {
  message: SystemInitMessage;
  sessionId?: string;
  selection?: SessionToolSelection;
}) {
  const [expanded, setExpanded] = useState(false);
  const oxap = (message as { oxap?: OxapInitDetails }).oxap;
  const choice = (key: SessionToolChoiceKey, label: string) => {
    const entries = key.startsWith('mcp:')
      ? oxap?.choices?.tool?.entries
      : oxap?.choices?.skill?.entries;
    return (
      sessionId &&
      entries?.some((entry) => entry.key === key) && (
        <OxapToolChoice sessionId={sessionId} selection={selection} choiceKey={key} label={label} />
      )
    );
  };

  return (
    <div class="py-1 px-2">
      <button
        onClick={() => setExpanded(!expanded)}
        class="flex items-center gap-2 text-[10px] text-fg-faint hover:text-fg-soft transition-colors"
      >
        <ChevronRightGlyph
          class={`w-3 h-3 transition-transform flex-shrink-0 ${expanded ? 'rotate-90' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          pathProps={{ strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 2 }}
        />
        <span class="font-medium">
          {[oxap && 'Session Started', message.model || 'unknown model']
            .filter(Boolean)
            .join(' · ')}
        </span>
        {message.mcp_servers && message.mcp_servers.length > 0 && (
          <span>
            · {message.mcp_servers.length} MCP server
            {message.mcp_servers.length !== 1 ? 's' : ''}
          </span>
        )}
        {message.tools && <span>· {message.tools.length} tools</span>}
      </button>

      {expanded && (
        <div class="mt-1.5 ml-5 space-y-1.5 text-[10px] text-fg-faint">
          {oxap && (
            <div>
              {[oxap.client, `OXAP ${oxap.version}`, message.permissionMode]
                .filter(Boolean)
                .join(' · ')}
            </div>
          )}
          {oxap?.contextWindow !== undefined && (
            <div>Context window: {oxap.contextWindow.toLocaleString()} tokens</div>
          )}
          {message.cwd && (
            <div>
              <span class="font-semibold text-fg-muted">cwd: </span>
              <span class="font-mono">{message.cwd}</span>
            </div>
          )}

          {message.mcp_servers && message.mcp_servers.length > 0 && (
            <div>
              <span class="font-semibold text-fg-muted">MCP Servers: </span>
              {message.mcp_servers.map((server: { id?: string; name: string; status: string }) => (
                <span key={server.id ?? server.name} class="font-mono">
                  {server.name}
                  {server.status && (
                    <span class={server.status === 'connected' ? 'text-success' : ''}>
                      ({server.status})
                    </span>
                  )}{' '}
                  {server.id && choice(`mcp:${server.id}`, server.name)}
                </span>
              ))}
            </div>
          )}

          {message.tools && (oxap || message.tools.length > 0) && (
            <div>
              <span class="font-semibold text-fg-muted">Tools ({message.tools.length}): </span>
              <span class="font-mono">{message.tools.join(', ')}</span>
              <PartialCatalogNote partial={oxap?.toolsPartial} />
            </div>
          )}

          {oxap?.skills && (
            <div>
              <span class="font-semibold text-fg-muted">Skills ({oxap.skills.length}): </span>
              <PartialCatalogNote partial={oxap.skillsPartial} />
              {oxap.skills.map(({ name, description, enabled }) => (
                <div key={name}>
                  <span class="font-mono">{name}</span> ({enabled ? 'Enabled' : 'Disabled'})
                  {enabled && choice(`skill:${name}`, name)}
                  {description && <div>{description}</div>}
                </div>
              ))}
            </div>
          )}

          {message.agents && message.agents.length > 0 && (
            <div>
              <span class="font-semibold text-fg-muted">Agents ({message.agents.length}): </span>
              <span class="font-mono">{message.agents.join(', ')}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SDKMessageRendererImpl({
  message,
  toolResultsMap,
  toolInputsMap,
  subagentMessagesMap,
  taskNotificationsMap,
  taskProgressMap,
  foldableToolUseIds,
  completedHookUuids,
  replacementStatusMap,
  sessionInfo,
  sessionId,
  resolvedQuestions,
  pendingQuestion,
  onQuestionResolved,
  onRewind,
  rewindingMessageUuid,
  taskContext,
  showSubagentMessages = false,
  flattenSubagentTools = false,
  showToolResultUserMessages = false,
  isRunning,
  runningToolUseIds,
  replacementStatus,
  isLiveTail = false,
  stopped,
  errorActions,
  disableDeliveryRetry,
  editableOxap,
  toolSelection,
}: Props) {
  const minimal = useChatDisplayMode() === 'minimal';
  if (isHyperNeoActionMessage(message)) {
    const actionMsg = message as HyperNeoActionMessage;
    if (actionMsg.action === 'sdk_resume_choice') {
      return (
        <SDKResumeChoiceMessage message={actionMsg} sessionId={sessionId ?? actionMsg.session_id} />
      );
    }
    return null;
  }

  const sdkMessage = message as SDKMessage;

  if (!isUserVisibleMessage(sdkMessage) && !isRenderableSystemMessage(sdkMessage)) {
    return null;
  }

  if (isSDKSystemInit(sdkMessage)) {
    if (taskContext || 'oxap' in sdkMessage) {
      return (
        <SystemInitPill
          message={sdkMessage as SystemInitMessage}
          sessionId={editableOxap ? sessionId : undefined}
          selection={toolSelection}
        />
      );
    }
    return null;
  }

  if (
    !showSubagentMessages &&
    isSubagentMessage(sdkMessage, subagentMessagesMap) &&
    !(
      isSDKSystemMessage(sdkMessage) &&
      (sdkMessage as { subtype?: string }).subtype === 'task_notification'
    )
  ) {
    return null;
  }

  if (!showToolResultUserMessages && isToolResultUserMessage(sdkMessage)) {
    return null;
  }

  if (
    isSDKSystemMessage(sdkMessage) &&
    (sdkMessage as { subtype?: string }).subtype === 'task_notification'
  ) {
    const toolUseId = (sdkMessage as { tool_use_id?: string }).tool_use_id;
    if (toolUseId && foldableToolUseIds?.has(toolUseId)) {
      return null;
    }
  }

  if (minimal && isActivityOnly(sdkMessage)) {
    return null;
  }

  let renderedMessage: JSX.Element | null = null;

  if (isSDKUserMessageReplay(sdkMessage)) {
    renderedMessage = (
      <SDKUserMessage
        message={sdkMessage}
        sessionInfo={sessionInfo}
        isReplay={true}
        sessionId={sessionId}
        showToolResultMessages={showToolResultUserMessages}
        disableDeliveryRetry={disableDeliveryRetry}
      />
    );
  } else if (isSDKUserMessage(sdkMessage)) {
    renderedMessage = (
      <SDKUserMessage
        message={sdkMessage}
        sessionInfo={sessionInfo}
        sessionId={sessionId}
        onRewind={onRewind}
        rewindingMessageUuid={rewindingMessageUuid}
        showToolResultMessages={showToolResultUserMessages}
        disableDeliveryRetry={disableDeliveryRetry}
      />
    );
  } else if (isSDKAssistantMessage(sdkMessage)) {
    renderedMessage = (
      <SDKAssistantMessage
        message={sdkMessage}
        toolResultsMap={toolResultsMap}
        subagentMessagesMap={subagentMessagesMap}
        taskNotificationsMap={taskNotificationsMap}
        taskProgressMap={taskProgressMap}
        replacementStatusMap={replacementStatusMap}
        sessionId={sessionId}
        resolvedQuestions={resolvedQuestions}
        pendingQuestion={pendingQuestion}
        onQuestionResolved={onQuestionResolved}
        flattenSubagentTools={flattenSubagentTools}
        isRunning={isRunning}
        runningToolUseIds={runningToolUseIds}
        stopped={stopped}
        errorActions={errorActions}
      />
    );
  } else if (isSDKResultMessage(sdkMessage)) {
    renderedMessage = <SDKResultMessage message={sdkMessage} />;
  } else if (isSDKSystemMessage(sdkMessage)) {
    renderedMessage = (
      <SDKSystemMessage
        message={sdkMessage}
        isLiveTail={isLiveTail}
        completedHookUuids={completedHookUuids}
      />
    );
  } else if (isSDKToolProgressMessage(sdkMessage)) {
    const toolInput = toolInputsMap?.get((sdkMessage as SDKToolProgressMessageType).tool_use_id);
    renderedMessage = (
      <ToolProgressCard
        toolName={sdkMessage.tool_name}
        toolInput={toolInput}
        elapsedTime={sdkMessage.elapsed_time_seconds}
        toolUseId={sdkMessage.tool_use_id}
        parentToolUseId={sdkMessage.parent_tool_use_id || undefined}
      />
    );
  } else if (isSDKAuthStatusMessage(sdkMessage)) {
    const authMessage = sdkMessage as SDKAuthStatusMessage;
    renderedMessage = (
      <AuthStatusCard
        isAuthenticating={authMessage.isAuthenticating}
        output={authMessage.output}
        error={authMessage.error}
        variant="default"
      />
    );
  } else if (isSDKRateLimitEvent(sdkMessage)) {
    renderedMessage = <SDKRateLimitEvent message={sdkMessage as SDKRateLimitEventType} />;
  } else if (isSDKPromptSuggestionMessage(sdkMessage)) {
    renderedMessage = <SDKPromptSuggestionMessage message={sdkMessage} />;
  } else if (isSDKToolUseSummaryMessage(sdkMessage)) {
    renderedMessage = <SDKToolUseSummaryMessage message={sdkMessage} />;
  } else {
    renderedMessage = (
      <div class="p-3 bg-surface-raised rounded">
        <div class="text-xs text-fg-muted mb-1">Unknown message type: {sdkMessage.type}</div>
        <details>
          <summary class="text-xs cursor-pointer text-fg-faint">Show raw data</summary>
          <pre class="text-xs mt-2 overflow-x-auto">{JSON.stringify(sdkMessage, null, 2)}</pre>
        </details>
      </div>
    );
  }

  if (!renderedMessage || !replacementStatus) {
    return renderedMessage;
  }

  return (
    <ReplacementStatusFrame status={replacementStatus}>{renderedMessage}</ReplacementStatusFrame>
  );
}

function areMessageRendererPropsEqual(prev: Props, next: Props): boolean {
  return (
    prev.message === next.message &&
    prev.toolResultsMap === next.toolResultsMap &&
    prev.toolInputsMap === next.toolInputsMap &&
    prev.subagentMessagesMap === next.subagentMessagesMap &&
    prev.taskNotificationsMap === next.taskNotificationsMap &&
    prev.taskProgressMap === next.taskProgressMap &&
    prev.foldableToolUseIds === next.foldableToolUseIds &&
    prev.completedHookUuids === next.completedHookUuids &&
    prev.replacementStatusMap === next.replacementStatusMap &&
    prev.sessionInfo === next.sessionInfo &&
    prev.sessionId === next.sessionId &&
    prev.resolvedQuestions === next.resolvedQuestions &&
    prev.pendingQuestion === next.pendingQuestion &&
    prev.onQuestionResolved === next.onQuestionResolved &&
    prev.onRewind === next.onRewind &&
    prev.rewindingMessageUuid === next.rewindingMessageUuid &&
    prev.taskContext === next.taskContext &&
    prev.showSubagentMessages === next.showSubagentMessages &&
    prev.flattenSubagentTools === next.flattenSubagentTools &&
    prev.showToolResultUserMessages === next.showToolResultUserMessages &&
    prev.isRunning === next.isRunning &&
    prev.runningToolUseIds === next.runningToolUseIds &&
    prev.replacementStatus === next.replacementStatus &&
    prev.isLiveTail === next.isLiveTail &&
    prev.stopped === next.stopped &&
    prev.errorActions === next.errorActions &&
    prev.disableDeliveryRetry === next.disableDeliveryRetry &&
    prev.editableOxap === next.editableOxap &&
    prev.toolSelection === next.toolSelection
  );
}

export const SDKMessageRenderer = memo(SDKMessageRendererImpl, areMessageRendererPropsEqual);
